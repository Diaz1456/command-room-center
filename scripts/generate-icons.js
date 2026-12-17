const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const src = path.join(root, 'public', 'icons', 'icon.svg');
const outDir = path.join(root, 'public', 'icons');

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const svg = fs.readFileSync(src);
  await sharp(svg).resize(192, 192).png().toFile(path.join(outDir, 'icon-192.png'));
  await sharp(svg).resize(512, 512).png().toFile(path.join(outDir, 'icon-512.png'));
  await sharp(svg).resize(64, 64).png().toFile(path.join(outDir, 'favicon-64.png'));
  console.log('Generated PWA icons in public/icons');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
