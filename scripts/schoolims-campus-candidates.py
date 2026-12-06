#!/usr/bin/env python3
"""Match the SchoolIMS master against a Telangana OSM extract. Outputs reviewable candidates."""
import argparse
import csv
import json
import math
import re
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path

import osmium


def text(value):
    if not value or value.casefold().strip() in {"not publicly available", "not applicable", "pending"}:
        return ""
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", value).casefold()))


def expanded(value):
    cleaned = f" {text(value)} "
    for abbreviation, expansion in (("hs", "high school"), ("h s", "high school"), ("ups", "upper primary school"),
                                    ("ps", "primary school"), ("em", ""), ("tm", ""), ("cbse", "")):
        cleaned = cleaned.replace(f" {abbreviation} ", f" {expansion} ")
    return " ".join(cleaned.split())


def km(lat, lng, other_lat, other_lng):
    return 111.2 * math.hypot(lat - other_lat, (lng - other_lng) * math.cos(math.radians(lat)))


def coordinates_of_way(way):
    points = {(node.lat, node.lon) for node in way.nodes if node.location.valid()}
    if not points:
        return None
    return tuple(sum(point[index] for point in points) / len(points) for index in range(2))


class TelanganaSchools:
    def __init__(self):
        self.places = defaultdict(list)
        self.schools = []

    def collect_school(self, osm_type, osm_id, tags, lat, lng):
        if tags.get("amenity") != "school" or not tags.get("name"):
            return
        names = set()
        for key in ("name", "name:en", "official_name", "alt_name"):
            names.update(expanded(name) for name in (tags.get(key) or "").split(";") if name)
        self.schools.append({
            "object": f"https://www.openstreetmap.org/{osm_type}/{osm_id}", "lat": lat, "lng": lng,
            "names": names, "name": tags["name"], "pin": text(tags.get("addr:postcode")),
            "localities": {text(tags.get(key)) for key in ("addr:place", "addr:city", "addr:village", "addr:suburb")} - {""},
            "udise": (tags.get("ref:udise") or tags.get("ref:UDISE") or "").strip(),
        })

    def node(self, node):
        tags = dict(node.tags)
        if not node.location.valid():
            return
        lat, lng = node.location.lat, node.location.lon
        if tags.get("place") in {"hamlet", "locality", "village", "suburb", "town", "city"}:
            for label in {text(tags.get(key)) for key in ("name", "name:en", "alt_name")} - {""}:
                self.places[label].append((lat, lng))
        self.collect_school("node", node.id, tags, lat, lng)

    def way(self, way):
        if way.tags.get("amenity") != "school" or not way.tags.get("name"):
            return
        point = coordinates_of_way(way)
        if point:
            self.collect_school("way", way.id, dict(way.tags), *point)


def trimmed_suffixes(name):
    words = name.split()
    # Campus locality may be appended to a registry or map name.
    return [" ".join(words[:-length]) for length in range(1, min(4, len(words) - 2))]


def school_names(row):
    locality_hints = [row.get("Town / village / habitation", ""), row.get("Mandal", "")]
    names = set()
    for raw in (row["Official school name"], row.get("Alternate name")):
        name = expanded(raw)
        if name:
            names.add(name)
        for hint in locality_hints:
            suffix = expanded(hint)
            if suffix and name.endswith(f" {suffix}"):
                names.add(name[:-(len(suffix) + 1)])
    return {name for name in names if len(name.split()) >= 2}


def location_match(row, feature, places):
    expected_pin = text(row.get("PIN code"))
    if expected_pin and feature["pin"] == expected_pin:
        return "same postal PIN"
    localities = {text(word) for word in re.split(r"[/,]", row.get("Town / village / habitation", ""))} - {""}
    mandal = text(row.get("Mandal"))
    if localities & feature["localities"]:
        return "matching mapped campus locality"
    for label in sorted(localities | {mandal}):
        if label and any(km(feature["lat"], feature["lng"], lat, lng) <= 3.0 for lat, lng in places[label]):
            return f"within 3 km of mapped {label}"
    return None


GENERIC_TOKENS = {
    "school", "schools", "high", "secondary", "primary", "upper", "public", "international",
    "academy", "educational", "education", "government", "model", "boys", "girls", "medium",
    "english", "telugu", "and", "the", "ward", "zphs", "mpps", "mpups", "kgbv",
}


def distinctive(name):
    return {word for word in name.split() if len(word) >= 3 and not word.isdecimal() and word not in GENERIC_TOKENS}


def fuzzy_name(source_names, map_names):
    for source in source_names:
        for mapped in map_names:
            left, right = distinctive(source), distinctive(mapped)
            shared = left & right
            union = left | right
            if not shared:
                continue
            similarity = SequenceMatcher(None, source, mapped).ratio()
            if len(shared) >= 2 and len(shared) / len(union) >= 0.55 and similarity >= 0.67:
                return True
            if left == right and similarity >= 0.85:
                return True
    return False


def match(rows, data):
    by_name = defaultdict(list)
    by_word = defaultdict(list)
    by_udise = defaultdict(list)
    for feature in data.schools:
        if feature["udise"]:
            by_udise[feature["udise"]].append(feature)
        for word in set().union(*(distinctive(name) for name in feature["names"])):
            by_word[word].append(feature)
        for name in feature["names"]:
            variants = {name}
            for stem in trimmed_suffixes(name):
                if stem.split()[-1] in {"school", "academy", "vidyalaya", "vidyalayam"}:
                    variants.add(stem)
            for variant in variants:
                by_name[variant].append(feature)
    found = []
    for row in rows:
        names = school_names(row)
        direct = {feature["object"]: feature for name in names for feature in by_name[name]}
        related = {feature["object"]: feature for name in names for word in distinctive(name) for feature in by_word[word]}
        candidates = {}
        for feature in by_udise.get(row["UDISE code"], []):
            if feature["object"] in direct or fuzzy_name(names, feature["names"]):
                candidates[feature["object"]] = (feature, "matching OSM UDISE and campus name")
        if not candidates:
            for osm_object, feature in (direct | related).items():
                if feature["udise"] and row["UDISE code"].isdigit() and feature["udise"] != row["UDISE code"]:
                    continue
                area = location_match(row, feature, data.places)
                if area and (osm_object in direct or fuzzy_name(names, feature["names"])):
                    name_evidence = "matching campus name" if osm_object in direct else "similar campus name"
                    candidates[osm_object] = (feature, f"{name_evidence} and {area}")
        matches = list(candidates.values())
        if not matches:
            continue
        feature, reason = matches[0]
        # A duplicate node and polygon can describe one campus. Separate sites require review.
        if any(km(feature["lat"], feature["lng"], other["lat"], other["lng"]) > 0.15 for other, _ in matches):
            continue
        feature, reason = sorted(matches, key=lambda item: item[0]["object"])[0]
        found.append({
            "source_id": row["Lead ID"], "lat": round(feature["lat"], 7), "lng": round(feature["lng"], 7),
            "evidence": feature["object"], "reason": reason, "osm_name": feature["name"],
        })
    # When the same object matches different source records, let a person resolve the campus.
    uses = defaultdict(int)
    for row in found:
        uses[row["evidence"]] += 1
    return [row for row in found if uses[row["evidence"]] == 1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("master_csv", type=Path)
    parser.add_argument("telangana_pbf", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.master_csv.open(encoding="utf-8-sig", newline="") as csv_file:
        rows = [row for row in csv.DictReader(csv_file) if text(row["Assigned executive"]) in {"arun", "naveen", "kiran"}]
    rows.sort(key=lambda row: (row["Priority"], row["Lead ID"]))
    handler = TelanganaSchools()
    tags = osmium.filter.TagFilter(
        ("amenity", "school"), *(("place", kind) for kind in ("hamlet", "locality", "village", "suburb", "town", "city"))
    )
    extract = osmium.FileProcessor(args.telangana_pbf, osmium.osm.NODE | osmium.osm.WAY).with_locations().with_filter(tags)
    for feature in extract:
        if feature.is_node():
            handler.node(feature)
        else:
            handler.way(feature)
    candidates = match(rows, handler)
    args.output.write_text(json.dumps({
        "attribution": "© OpenStreetMap contributors, ODbL 1.0",
        "source": "https://download.openstreetmap.fr/extracts/asia/india/",
        "candidates": candidates,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    priority = {row["Lead ID"]: row["Priority"] for row in rows}
    print(f"{len(candidates)} candidate campus pins, including {sum(priority[row['source_id']] == 'A' for row in candidates)} Priority A")


if __name__ == "__main__":
    main()
