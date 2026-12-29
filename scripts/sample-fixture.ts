// Renders the bundled sample episode (src/server/fixtures/sample/mock-episode.mp4): one still card per shot, held for
// that shot's seconds, captions burned in. Run from the repo root with ffmpeg on PATH: pnpm exec tsx scripts/sample-fixture.ts
// Card text uses system fonts (Arial or Helvetica on macOS), so re-run it on a Mac to keep the committed look.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { sampleCaptions, sampleShotSeconds } from '../src/server/sample.js';

const target = 'src/server/fixtures/sample/mock-episode.mp4';
const titles = [
  'A DEAD MAN CALLED.', 'HE KNOWS HER NAME.', 'THE DATE IS WRONG.', 'SOMEONE WHISPERS.', 'THE ROOM IS EMPTY.',
  'ONE LAST LOCATION.', 'THE BACK DOOR.', 'A CLICK OUTSIDE.', 'HE CALLS AGAIN.', 'THE LOCK TURNS.',
];
// night blue to signal red as the episode closes in
const backgrounds = ['#161f33', '#252e49', '#2f2846', '#38283d', '#233541', '#1a3837', '#3c3426', '#41272c', '#482231', '#4f1c29'];
const font = `font-family="Arial, Helvetica, sans-serif"`;
const clock = (second: number) => `00:${String(second).padStart(2, '0')}`;

function card(index: number, start: number): string {
  const count = sampleShotSeconds.length;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="640" viewBox="0 0 360 640">
  <rect width="360" height="640" fill="${backgrounds[index]}"/>
  <text x="28" y="42" ${font} font-size="12" letter-spacing="1.2" fill="#c3cad8">PLAYABLE MOCK · ${clock(start)}</text>
  <text x="180" y="115" ${font} font-size="20" font-weight="bold" fill="#ffffff" text-anchor="middle">${titles[index]}</text>
  <rect x="34" y="148" width="292" height="292" rx="4" fill="#000000" fill-opacity=".28"/>
  <rect x="111" y="183" width="138" height="215" rx="12" fill="none" stroke="#ffffff" stroke-opacity=".32" stroke-width="2.5"/>
  <rect x="128" y="210" width="104" height="7" rx="3.5" fill="#ffffff" fill-opacity=".28"/>
  <rect x="128" y="235" width="${Math.round(104 * (index + 1) / count)}" height="3" fill="#efc865"/>
  <circle cx="180" cy="292" r="31" fill="#ffffff" fill-opacity=".05" stroke="#ffffff" stroke-opacity=".3" stroke-width="1.5"/>
  <path d="M165 292 h6 l4 -10 l6 22 l5 -12 h9" fill="none" stroke="#efc865" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
  <text x="180" y="352" ${font} font-size="14" letter-spacing="1" fill="#c3cad8" text-anchor="middle">${index + 1} / ${count}</text>
  <rect x="18" y="500" width="324" height="92" rx="4" fill="#000000" fill-opacity=".85"/>
  <text x="180" y="553" ${font} font-size="18" font-weight="bold" fill="#ffffff" text-anchor="middle">${sampleCaptions[index]}</text>
</svg>`;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-sample-fixture-'));
try {
  const cards = sampleShotSeconds.map((_, index) => {
    const file = path.join(work, `card-${index + 1}.png`);
    const start = sampleShotSeconds.slice(0, index).reduce((sum, s) => sum + s, 0);
    fs.writeFileSync(file, new Resvg(card(index, start), { fitTo: { mode: 'width', value: 360 } }).render().asPng());
    return file;
  });
  execFileSync('ffmpeg', [
    '-v', 'error', '-y',
    ...cards.flatMap((file, index) => ['-loop', '1', '-framerate', '10', '-t', String(sampleShotSeconds[index]), '-i', file]),
    '-filter_complex', `${cards.map((_, index) => `[${index}:v]`).join('')}concat=n=${cards.length}:v=1:a=0,format=yuv420p[v]`,
    '-map', '[v]', '-r', '10', '-c:v', 'libx264', '-preset', 'veryslow', '-crf', '30', '-threads', '1',
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-movflags', '+faststart', target,
  ], { stdio: 'inherit' });
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
