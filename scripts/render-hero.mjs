// Redraws the picture at the top of the README from a real session.
//
//   npm run build && npm run hero
//
// It runs scripts/e2e.mjs, the same end-to-end session the README quotes, and
// draws two of the exchanges it prints: one prediction being logged, and the
// scorecard. The text is what the server returned. What is cut is marked with
// a "..." line: the model's calibration table and tags. Long lines are wrapped
// to the width of the picture. The colours are added here, since an MCP tool
// result has none: the call is bold, "overconfident" is amber, "consistent" is
// green, and "too few to say" is grey.
//
// Not checked in CI. The session is seeded relative to today, so the dates in
// it change every day. Run it by hand when the scorecard's wording changes,
// look at the result, and commit it.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { BLANK, ELLIPSIS, blocks, prompt, styled, writeHero } from "./lib/terminal-svg.mjs";

const run = spawnSync(process.execPath, [fileURLToPath(new URL("e2e.mjs", import.meta.url))], { encoding: "utf8" });
if (run.status !== 0) {
  console.error(run.stdout, run.stderr);
  process.exit(1);
}
// Everything from the last rule on is the script's own sign-off.
const session = blocks(run.stdout.slice(0, run.stdout.lastIndexOf(`\n${"-".repeat(72)}`)));
const find = (start) => {
  const block = session.find(({ head }) => head.startsWith(`> ${start}`));
  if (!block) throw new Error(`e2e.mjs printed no "${start}" exchange`);
  return block;
};

const RULES = [
  { re: /\boverconfident\b(?! by)/, color: "yellow" },
  { re: /\bconsistent$/, color: "green" },
  { re: /too few to say/, color: "muted" },
];
const call = ({ head }) => {
  const [, name, args] = /^> (\S+) (.*)$/.exec(head);
  return prompt(">", name, args);
};
const body = (lines) => lines.map((line) => styled(line, RULES));

const logged = find('predict {"claim":"The queue consumer');
const card = find("scorecard {}");
// The model's card: keep its three summary lines, cut the table and tags.
const model = card.body.findIndex((line) => line.startsWith("The model:"));
if (model === -1) throw new Error("the scorecard has no card for the model");

const ok = await writeHero({
  dir: fileURLToPath(new URL("../.github/readme", import.meta.url)),
  title: "receipts",
  label:
    "A session with the receipts MCP server. A prediction is logged at 90 percent, then the scorecard is read back: a Brier score, a calibration table that compares what was said with what happened, and a verdict for each row. The human's ten predictions at 90 percent came true six times and are marked overconfident. The model is scored separately.",
  build: () => [call(logged), ...body(logged.body), BLANK, call(card), ...body(card.body.slice(0, model + 3)), ELLIPSIS],
});
process.exit(ok ? 0 : 1);
