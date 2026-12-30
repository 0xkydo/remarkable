#!/usr/bin/env node
// Deterministic long fixture: ~55 pages of headings, prose, tables, code and references.
// Usage: node fixtures/generate-long.mjs [outPath]
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(process.argv[2] ?? join(here, "generated", "long-document.html"));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(0x5eed1234);
const pick = (list) => list[Math.floor(rand() * list.length)];
const words = (
  "reading pagination document converter browser layout page margin font glyph corpus settle deadline anchor figure caption fragment column reader library device screen vector render cadence latency memory sync upload hash state verify journal tablet ink contrast typography measure line height leading kerning hyphen ligature widow orphan break flow block inline table caption index cache queue shard frame buffer clock timer probe signal noise density grain surface texture pattern lattice model tensor matrix vector scalar gradient loss bound kernel margin"
).split(" ");

function sentence(min = 8, max = 22) {
  const n = min + Math.floor(rand() * (max - min));
  const parts = [];
  for (let i = 0; i < n; i++) parts.push(words[Math.floor(rand() * words.length)]);
  const text = parts.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1) + ".";
}

function paragraph(sentences = 4) {
  return Array.from({ length: sentences }, () => sentence()).join(" ");
}

const sectionTitles = [
  "Reading models",
  "Page geometry",
  "Settling conditions",
  "Failure taxonomy",
  "Fonts and glyph coverage",
  "Pagination and fragmentation",
  "Rasterization",
  "Link annotations",
  "Determinism",
  "Corpus design",
  "Measurement",
  "Integration",
];

const parts = [];
for (let chapter = 1; chapter <= 14; chapter++) {
  const title = `${chapter}. ${sectionTitles[(chapter - 1) % sectionTitles.length]}`;
  parts.push(`<h1 id="chapter-${chapter}">${title}</h1>`);
  parts.push(`<p class="lede">${paragraph(4)}</p>`);
  for (let section = 1; section <= 4; section++) {
    parts.push(`<h2 id="c${chapter}s${section}">${chapter}.${section} ${pick(sectionTitles)}</h2>`);
    parts.push(`<p>${paragraph(5)}</p>`);
    parts.push(`<p>${paragraph(5)}</p>`);
    if (section === 2) {
      parts.push(`<figure><img src="../assets/photo-lazy.png" alt="figure" width="800" height="500">
        <figcaption><b>Figure ${chapter}.${section}.</b> ${sentence(10, 18)}</figcaption></figure>`);
    }
    if (section === 3) {
      const rows = Array.from({ length: 6 }, (_, i) => `<tr><td>${chapter}.${section}.${i + 1}</td><td>${(0.4 + rand() * 0.5).toFixed(3)}</td><td>${pick(words)}</td></tr>`).join("");
      parts.push(`<table><caption><b>Table ${chapter}.${section}.</b> ${sentence(8, 14)}</caption>
        <thead><tr><th>Case</th><th>Score</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table>`);
    }
    if (section === 4) {
      parts.push(`<pre><code>const c${chapter} = { threshold: ${(rand() * 10).toFixed(2)}, retries: ${1 + Math.floor(rand() * 5)}, label: "${pick(words)}" };</code></pre>`);
    }
    parts.push(`<p>${paragraph(4)}</p>`);
  }
}

const references = Array.from({ length: 18 }, (_, i) =>
  `<li>${String.fromCharCode(65 + (i % 26))}. Author. “${sentence(5, 10)}” <em>Journal of ${pick(sectionTitles)}</em>, ${2004 + (i % 20)}.</li>`,
).join("");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Long Document Fixture — ${12} chapters</title>
<style>
  body { margin: 0; font: 10.5pt/1.45 "Times New Roman", Times, serif; color: #111; }
  header { border-bottom: 1.5pt solid #111; padding-bottom: 10pt; margin-bottom: 14pt; }
  h1 { font-size: 17pt; margin: 18pt 0 6pt; break-after: avoid; }
  h2 { font-size: 12pt; margin: 12pt 0 4pt; break-after: avoid; }
  p { margin: 0 0 6pt; text-align: justify; hyphens: auto; }
  .lede { font-size: 11pt; }
  figure { margin: 8pt 0 10pt; break-inside: avoid; }
  figure img { width: 100%; height: auto; display: block; border: 0.5pt solid #ccd; }
  figcaption, caption { font: 8.5pt/1.35 Arial, sans-serif; color: #333; margin-top: 3pt; text-align: left; }
  table { width: 100%; border-collapse: collapse; font: 8.5pt/1.3 Arial, sans-serif; margin: 6pt 0 10pt; break-inside: avoid; }
  th, td { border-bottom: 0.5pt solid #bbb; padding: 2.5pt 4pt; text-align: left; }
  pre { font: 8pt/1.35 Menlo, monospace; background: #f6f6f4; border: 0.5pt solid #ddd; padding: 6pt; margin: 6pt 0 10pt; break-inside: avoid; }
  .refs { break-before: page; }
  .refs li { font-size: 8.5pt; margin-bottom: 3pt; }
</style>
</head>
<body>
<header>
  <h1 style="margin:0">A Long Document for Pagination Testing</h1>
  <p style="margin:0;font:8.5pt/1.35 Arial,sans-serif;color:#555">generated fixture · seed 0x5eed1234 · 14 chapters · ${parts.length} blocks</p>
</header>
${parts.join("\n")}
<section class="refs"><h1>References</h1><ol>${references}</ol></section>
</body>
</html>
`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, html);
process.stdout.write(`${outPath} (${(html.length / 1024).toFixed(0)} KiB)\n`);
