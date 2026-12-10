import fs from 'fs';
import path from 'path';

const root = path.resolve('.');
const dist = path.join(root, 'dist');

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

const staticDirs = [
  'about_vibes_caf',
  'artisanal_warmth',
  'branches_vibes_caf',
  'contact_vibes_caf',
  'gallery_vibes_caf',
  'home_vibes_caf',
  'menu_vibes_caf',
  'reviews_vibes_caf',
  'login_vibes_caf',
  'worker_dashboard_vibes_caf',
  'admin_dashboard_vibes_caf',
  'public',
  'portfolio'
];

for (const dir of staticDirs) {
  const src = path.join(root, dir);
  if (fs.existsSync(src)) {
    fs.cpSync(src, path.join(dist, dir), { recursive: true });
  }
}

const staticFiles = ['standalone_review.html'];
for (const file of staticFiles) {
  const src = path.join(root, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(dist, file));
  }
}

console.log('Built static Netlify publish directory at ./dist');
