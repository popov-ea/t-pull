// Enforces the minimum line-coverage floor for the test suite.
//
// Usage (read the report from a file or from stdin):
//   npm run test:coverage 2>&1 | npm run check:coverage
//   npm run test:coverage 2>&1 | tee coverage-report.txt
//   npm run check:coverage -- coverage-report.txt
//
// The floor (percent of covered lines) defaults to 90 and can be overridden
// with COVERAGE_FLOOR. Branch and function coverage are printed for
// visibility but not gated. Exits 1 when the report is missing, unparseable
// or below the floor; exits 2 on usage errors.
import { readFile } from "node:fs/promises";

const FLOOR = Number(process.env.COVERAGE_FLOOR ?? 90);
if (!Number.isFinite(FLOOR) || FLOOR < 0 || FLOOR > 100) {
  console.error(
    `check:coverage: COVERAGE_FLOOR must be a number from 0 to 100 (got ${process.env.COVERAGE_FLOOR}).`,
  );
  process.exit(2);
}

const [reportPath] = process.argv.slice(2);
let report;
try {
  if (reportPath) {
    report = await readFile(reportPath, "utf8");
  } else {
    report = await new Promise((resolve, reject) => {
      let data = "";
      process.stdin.on("data", (chunk) => (data += chunk));
      process.stdin.on("end", () => resolve(data));
      process.stdin.on("error", reject);
    });
  }
} catch (error) {
  console.error(
    `check:coverage: cannot read the coverage report${reportPath ? ` (${reportPath})` : ""}: ${error.message}.`,
  );
  process.exit(2);
}

const line = report
  .split("\n")
  .find((entry) => /^\s*#\s*all files\s*\|/.test(entry));
if (!line) {
  console.error(
    "check:coverage: no 'all files' summary row found. Run `npm run test:coverage` first and point this at its output.",
  );
  process.exit(1);
}

// Row format: "# all files | 93.27 | 81.26 | 92.80 |" (lines, branches, functions).
const [lines, branches, functions] = line
  .split("|")
  .slice(1, 4)
  .map((cell) => Number(cell));
if ([lines, branches, functions].some((value) => !Number.isFinite(value))) {
  console.error(`check:coverage: cannot parse the 'all files' row: ${line.trim()}`);
  process.exit(1);
}

console.log(
  `coverage: lines ${lines}% (floor ${FLOOR}%), branches ${branches}%, functions ${functions}%`,
);
if (lines < FLOOR) {
  console.error(
    `check:coverage: line coverage ${lines}% is below the floor of ${FLOOR}%.`,
  );
  process.exit(1);
}
console.log("check:coverage: OK");
