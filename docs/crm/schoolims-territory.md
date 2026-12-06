# SchoolIMS territory rollout

## Staging

1. Deploy the SuperAdmin backend and frontend together. Apply the dedicated CRM migration with `node src/db/applyCrmMigrations.js` against the staging `CRM_DATABASE_URL`. Use an active management login outside the three rep accounts.
2. In **SchoolIMS Territories → Management → Import**, upload the master CSV, coverage CSV, intelligence workbook, and each rep CSV. Select the exact active directory accounts for Arun, Naveen, and Kiran. The preview shows assignment totals, existing-account matches and records held for review. Applying it scopes the confirmed rep accounts and invalidates their internal sessions. Replaying a batch or importing the same source Lead IDs preserves CRM activity, verified pins and later transfers.
3. Verify the expected 415 Arun, 400 Naveen and 407 Kiran source rows. There are 13 Priority A records, 232 government/aided references, and 2,272 coverage rows. Existing customer or ambiguous CRM matches can lower the count that gets assigned until reviewed.
4. Load the four-week draft from a management-selected Monday. Verify the Maddur office base with on-site evidence and configure the approved monthly cap and operating allowances. Confirm appointments and review the full return loop before starting scheduled field work.
5. Create the private Supabase Storage bucket `schoolims-sales-assets` on the School storage project. Cap files at 5 MB and allow `image/png`, `image/jpeg`, and `application/pdf`. The backend service role writes the files. Published brochures are available through their revocable portal links. Receipts remain private. Upload and publish the approved sales material from the **Brochures** tab.

## Telangana maps and routing

- Generate map candidates from the [Telangana OpenStreetMap extract](https://download.openstreetmap.fr/extracts/asia/india/telangana-latest.osm.pbf). Install the `osmium` Python package in a virtual environment and run `python scripts/schoolims-campus-candidates.py MASTER.csv telangana.osm.pbf candidates.json`. Upload the JSON from the management import tab. Review ambiguous campuses manually. The portal labels mapped results as candidates and uses verified campus pins for road legs. [OpenStreetMap attribution and licensing](https://www.openstreetmap.org/copyright)
- Build the Telangana graph on a private [Valhalla host](https://github.com/valhalla/valhalla) using the same extract. Generate the configuration with `valhalla_build_config --mjolnir-tile-dir /srv/valhalla/tiles > /srv/valhalla/valhalla.json`, build with `valhalla_build_tiles -c /srv/valhalla/valhalla.json /srv/valhalla/telangana.osm.pbf`, and serve using `valhalla_service /srv/valhalla/valhalla.json 2`. Restrict ingress to the backend. If the service sits behind an authenticated HTTPS gateway, set `VALHALLA_AUTH_TOKEN` for its bearer credential.
- Set `VALHALLA_URL` to the private base URL, with `route` reachable under that base. Set `VALHALLA_GRAPH_VERSION` to the extract date or build identifier. Ride both vehicle profiles in staging. Failed routes or unverified pins appear as pending. Track routing availability and the count of pending pins during the pilot.

## Pilot acceptance

- Sign in as each of the three reps. Confirm their routes, school search, visits, and follow-ups are scoped to the assigned account. Sign in as management to verify the team report, export, and a test transfer.
- Verify campus pins and drive two routes per rep. Compare the suggested legs and return distance against odometer readings. Test poor accuracy, location permission denial, and retrying a previously saved visit after reconnecting.
- Open WhatsApp from Android and desktop for a test contact. Confirm the prepared message, public brochure link, file share/download, and separate manual outcome. Use a test recipient for pilot checks.
- For a full local import rehearsal with the attached files, run `SCHOOLIMS_TERRITORY_SOURCE_DIR="$HOME/Downloads" node --test test/crm/territory.test.js`. The test uses isolated databases and a route-provider fixture. Its road test validates round-trip accounting and budget gates independently of a live map service.

### Hosted route estimates

A Catalyst code bundle can run Valhalla over loopback on port 19912. Package the Linux x64 Valhalla 3.9.3 executable and its shared libraries, a compatible regional `tiles.tar`, and the Valhalla `config.json` under `routing/`. Bind the service to `tcp://127.0.0.1:19912`. Include `release.json` with a `graphVersion` value to invalidate routes after graph changes. Pass the existing bundle directory as `CATALYST_TERRITORY_ROUTER_DIR` when preparing a subsequent release. Managed `VALHALLA_URL` takes precedence when configured.

The UDISE+ v1.0 snapshot adds candidate pins only where the school ID, name, and location evidence agree. Grouped coordinates are held for review. Campus candidates and the Maddur town reference are eligible for clearly marked route estimates. Field-day approval requires verified pins, appointments, and an operating budget. [UDISE+ coordinate snapshot and license](https://github.com/DavidChristopherNelson/india-school-coordinates/releases/tag/v1.0)
