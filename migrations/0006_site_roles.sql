-- The role now belongs to each assigned site. users.role with all_sites = 1 is the role on every other site,
-- users.role = 'admin' still means everything. 'none' takes a site away from someone who sees all of them.
ALTER TABLE user_sites ADD COLUMN role TEXT NOT NULL DEFAULT 'reader' CHECK (role IN ('none', 'reader', 'editor'));
UPDATE user_sites SET role = 'editor' WHERE user_id IN (SELECT id FROM users WHERE role = 'editor');
