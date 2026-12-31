-- For 'oauth' password_enc holds the encrypted tokens and login stays empty.
ALTER TABLE wp_connections ADD COLUMN auth TEXT NOT NULL DEFAULT 'password' CHECK (auth IN ('password', 'oauth'));
-- The plugin ends every OAuth authorization at this time and an administrator has to approve it again.
ALTER TABLE wp_connections ADD COLUMN oauth_until TEXT;
