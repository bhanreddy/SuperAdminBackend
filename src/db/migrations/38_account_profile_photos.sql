-- The account ID comes from server authentication and also supports legacy founders.
CREATE TABLE IF NOT EXISTS public.account_profile_photos (
  account_id uuid PRIMARY KEY,
  photo_jpeg bytea NOT NULL CHECK (octet_length(photo_jpeg) BETWEEN 1 AND 524288)
);

ALTER TABLE public.account_profile_photos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_profile_photos FROM PUBLIC;
