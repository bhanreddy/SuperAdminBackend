-- A platform session actor has a directory link and no standalone credential.
ALTER TABLE rev_users ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE rev_users ADD COLUMN superadmin_user_id uuid UNIQUE;
ALTER TABLE rev_users ADD CONSTRAINT rev_users_auth_source CHECK (
  (superadmin_user_id IS NULL AND token_hash IS NOT NULL)
  OR (superadmin_user_id IS NOT NULL AND token_hash IS NULL AND role = 'admin')
);
