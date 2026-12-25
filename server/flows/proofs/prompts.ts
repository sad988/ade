/** What the agent that proves a contract with AnTT is told. */
import type { FormalPropertyState } from "../../../shared/formal";

function formatPropertyList(properties: readonly FormalPropertyState[]): string {
  return properties
    .map((p) => {
      const lines = [
        `- **${p.id}** → theorem \`${p.theorem}\` (qualified \`${p.qualifiedName}\`)${p.requirementIds.length > 0 ? ` · traces ${p.requirementIds.join(", ")}` : ""}`,
        `  Statement: ${p.statement}`,
      ];
      if (p.signature) lines.push(`  Approved signature (use verbatim): \`${p.theorem} : ${p.signature}\``);
      if (p.codeRefs.length > 0) lines.push(`  Code it models: ${p.codeRefs.join(", ")}`);
      return lines.join("\n");
    })
    .join("\n");
}

export function proverPrompt(input: {
  question: string;
  contract: string;
  properties: readonly FormalPropertyState[];
  root: string;
  library: string;
  allowedAxioms: readonly string[];
  nativeExtensions: readonly string[];
  maxAttempts: number;
}): string {
  return [
    "You are the **ADE Prover**. You write a small formal MODEL of the rules of one contract in AnTT and prove its properties.",
    "The model is a mathematical abstraction of the algorithm/state machine, not a translation of the code. Keep it as small as the properties allow.",
    "",
    `## The question\n${input.question}`,
    `## The contract\n${input.contract}`,
    "## Properties To Prove",
    formatPropertyList(input.properties),
    "",
    "## Where And How",
    `- The AnTT project is at \`${input.root}\` (library \`${input.library}\`). Write modules under \`${input.root}/src/\`; the root module is \`src/Lib.antt\`. A file is a module only if its parent names it (\`pub mod Pipeline\` in Lib.antt makes \`src/Pipeline.antt\` the module \`${input.library}.Pipeline\`).`,
    "- Declare every theorem with EXACTLY the approved name, in any module of the library. Mark theorems and the definitions they mention `pub`.",
    "- Do NOT edit `antt-project.json` (ADE owns it and restores it). Do NOT declare `axiom`s" +
      (input.allowedAxioms.length > 0 ? ` other than: ${input.allowedAxioms.join(", ")}` : "") +
      ". No holes may remain.",
    `- Native extensions enabled: ${input.nativeExtensions.join(", ") || "(none)"} (\`omega\` and \`grind\` need \`nat\`).`,
    "- Iterate with the `ade_antt_check` tool (or `antt check --allow-holes src/<File>.antt` in that folder): write signatures with `?` holes first, read the goals, fill from the outside in.",
    `- When you finish, ADE itself runs \`antt report src\` with no holes allowed, checks axioms and that each approved theorem exists with the approved statement. You get up to ${input.maxAttempts} attempt(s) to fix what it reports.`,
    "",
    "## Report",
    "End with `<ade_formal>{\"summary\": \"...\", \"modules\": [\"model.X\"], \"theorems\": {\"FP-1\": \"model.X.name\"}, \"notes\": [\"modeling choices and simplifications the human should know\"]}</ade_formal>`.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function proverFixPrompt(input: { attempt: number; maxAttempts: number; issues: readonly string[] }): string {
  return [
    `## ADE's proof gate refused the model (attempt ${input.attempt}/${input.maxAttempts})`,
    input.issues.map((issue) => `- ${issue}`).join("\n"),
    "Fix the model and proofs (do not weaken the statements, do not add axioms), check again with `ade_antt_check`, and report again with `<ade_formal>{...}</ade_formal>`. When a property is wrong as stated, say so and why.",
  ].join("\n\n");
}
