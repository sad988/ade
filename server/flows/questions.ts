/** Questions to the person: one sentence, a few answers to choose from, and what ADE advises. */
import type { PersonQuestion } from "../../shared/flows";

const MAX_QUESTION = 240;
const MAX_OPTION = 200;
const MAX_DETAILS = 3_000;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const FORM =
  "a question to the person is `{ text, options: [{ answer, effect }], recommended, reason }`: one sentence in `text`, 2 or 3 options, " +
  "`recommended` repeats the `answer` of the option you advise, `reason` says why in one sentence";

export type ReadQuestion = { question: PersonQuestion | null; problem?: string };

/** `problem` tells the agent what to correct; `question` is still usable when it does not. */
export function readQuestion(value: unknown): ReadQuestion {
  if (typeof value === "string") {
    const whole = value.trim();
    if (!whole) return { question: null };
    return { question: shortened({ text: whole, options: [] }), problem: `${FORM}.` };
  }
  const obj = record(value);
  const asked = text(obj.text);
  if (!asked) return { question: null };
  const options = (Array.isArray(obj.options) ? obj.options : [])
    .map((entry) => (typeof entry === "string" ? { answer: entry.trim(), effect: "" } : { answer: text(record(entry).answer), effect: text(record(entry).effect) }))
    .filter(({ answer }) => answer);
  const wanted = text(obj.recommended).toLowerCase();
  const recommended = options.find(({ answer }) => answer.toLowerCase() === wanted)?.answer;
  const reason = text(obj.reason);
  const details = text(obj.details);
  const question = shortened({
    text: asked,
    options,
    ...(recommended ? { recommended } : {}),
    ...(reason ? { reason } : {}),
    ...(details ? { details } : {}),
  });
  if (options.length < 2 || options.length > 3 || !recommended) return { question, problem: `${FORM}.` };
  if (asked.length > MAX_QUESTION) return { question, problem: `the question is too long: at most ${MAX_QUESTION} characters, background goes into \`details\`.` };
  if (options.some(({ answer, effect }) => answer.length + effect.length > MAX_OPTION)) {
    return { question, problem: `an option is too long: at most ${MAX_OPTION} characters for \`answer\` and \`effect\` together.` };
  }
  return { question };
}

/** A long text becomes its first sentence; the whole of it stays in the details. */
function shortened(question: PersonQuestion): PersonQuestion {
  if (question.text.length <= MAX_QUESTION && !question.text.includes("\n")) return question;
  const line = question.text.split("\n")[0]!.trim();
  const sentence = /^.{20,}?[.?!](?=\s|$)/.exec(line)?.[0] ?? line;
  const short = sentence.length <= MAX_QUESTION ? sentence : `${sentence.slice(0, MAX_QUESTION - 1).trimEnd()}…`;
  return { ...question, text: short, details: [question.text, question.details].filter(Boolean).join("\n\n").slice(0, MAX_DETAILS) };
}

/** Several questions of one flow, asked at once. */
export function joinedQuestion(questions: readonly PersonQuestion[]): PersonQuestion {
  if (questions.length === 1) return questions[0]!;
  return shortened({ text: questions.map(({ text: asked }) => asked).join(" "), options: [], details: questions.map(questionText).join("\n\n") });
}

/** The whole question as text, for the forum. */
export function questionText({ text: asked, options, recommended, reason, details }: PersonQuestion): string {
  const lines = options.map(({ answer, effect }) => `- ${answer === recommended ? `**${answer}** (đề xuất)` : answer}${effect ? `: ${effect}` : ""}`);
  return [asked, lines.join("\n"), recommended && reason ? `Vì sao: ${reason}` : "", details].filter(Boolean).join("\n\n");
}

/** One line for notifications and status texts. */
export const questionLine = ({ text: asked, recommended }: PersonQuestion): string => (recommended ? `${asked} Đề xuất: ${recommended}` : asked);

const firstLine = (evidence: string): string => {
  const line = evidence.split("\n").map((part) => part.trim()).find((part) => part && !part.startsWith("$ ") && !/^The contract tests failed/.test(part)) ?? "";
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
};

export function stuckQuestion(input: { why: string; times: number; same: boolean; evidence: string }): PersonQuestion {
  const { why, times, same, evidence } = input;
  const seen = firstLine(evidence);
  return shortened({
    text: same ? `Cùng một lỗi lặp lại ${times} lần (${why}). Làm tiếp thế nào?` : `Đã sửa ${times} lần mà chưa đạt (${why}). Làm tiếp thế nào?`,
    options: [
      { answer: "Đổi cách làm, không lặp lại cách cũ", effect: "tranh luận lại từ nguyên nhân gốc, được thêm lượt" },
      { answer: "Thử lại như cũ", effect: "chỉ hợp khi bạn vừa sửa môi trường" },
    ],
    recommended: "Đổi cách làm, không lặp lại cách cũ",
    reason: seen ? `lần cuối vẫn lỗi: ${seen}` : "cách cũ không đi tiếp được",
    details: evidence.slice(0, MAX_DETAILS),
  });
}

export function disagreementQuestion(input: { rounds: number; proposal: string; objections: readonly string[] }): PersonQuestion {
  const { rounds, proposal, objections } = input;
  return shortened({
    text: `Hai bên chưa thống nhất sau ${rounds} vòng. Theo bên nào?`,
    options: [
      { answer: "Theo phản biện", effect: firstLine(objections[0] ?? "") },
      { answer: "Giữ đề xuất", effect: firstLine(proposal) },
    ],
    recommended: "Theo phản biện",
    reason: "phản biện chỉ chặn khi thấy kết quả sẽ sai",
    details: `Đề xuất: ${proposal}\n\nPhản đối:\n${objections.map((objection) => `- ${objection}`).join("\n")}`.slice(0, MAX_DETAILS),
  });
}

export function brokenStepQuestion(message: string): PersonQuestion {
  return shortened({
    text: `Bước này bị lỗi: ${firstLine(message).replace(/[.\s]+$/, "")}. Thử lại không?`,
    options: [
      { answer: "Thử lại", effect: "làm lại bước này" },
      { answer: "Đổi cách làm", effect: "tranh luận lại, tránh bước vừa lỗi" },
    ],
    recommended: "Thử lại",
    reason: "lỗi nằm ngoài nội dung của luồng",
    details: message.slice(0, MAX_DETAILS),
  });
}
