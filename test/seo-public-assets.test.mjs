import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("source robots advertises only the public sitemap and sitemap excludes room URLs", () => {
  const robots = read("client/public/robots.txt");
  assert.match(robots, /^Sitemap: https:\/\/pillowfort\.xyz\/sitemap\.xml$/m);
  const sitemap = read("client/public/sitemap.xml");
  assert.deepEqual([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(x => x[1]), ["https://pillowfort.xyz/"]);
});
