#!/usr/bin/env node
// Propose a test kind per tests/**/*.test.mjs from code signals (#473). Prints JSON.
//   node scripts/propose-test-kinds.mjs [--root tests]
import fs from "node:fs";
import { listTestFiles, proposeKind } from "./test-kinds-signals.mjs";

const i = process.argv.indexOf("--root");
const root = i > 0 ? process.argv[i + 1] : "tests";
const files = listTestFiles(root);
if (files.length < 1) {
  console.error(`only 0 test files found under ${root}: the scan has gone blind`);
  process.exit(2);
}
const out = files.map((f) => ({ file: f, ...proposeKind(f, fs.readFileSync(f, "utf8")) }));
console.log(JSON.stringify(out, null, 2));
