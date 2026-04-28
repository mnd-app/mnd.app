import { NextResponse } from "next/server";
import { getCurrentUserFromCookieHeader } from "@/lib/auth";
import { findSubjectById } from "@/lib/subjects";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
const GEMINI_TIMEOUT_MS = 12000;

type StudySmartQuestion = {
  prompt: string;
  options: string[];
  correctIndex: number;
  rationale: string;
};

function looksSyntheticNotesText(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.startsWith("infer a likely topic") ||
    normalized.includes("generate full study output from these uploaded") ||
    normalized.includes("generate full study output from this uploaded") ||
    normalized.includes("generate full study output from this youtube source")
  );
}

function extractText(payload: unknown): string {
  if (
    payload &&
    typeof payload === "object" &&
    "candidates" in payload &&
    Array.isArray(payload.candidates)
  ) {
    for (const candidate of payload.candidates) {
      if (
        candidate &&
        typeof candidate === "object" &&
        "content" in candidate &&
        candidate.content &&
        typeof candidate.content === "object" &&
        "parts" in candidate.content &&
        Array.isArray(candidate.content.parts)
      ) {
        for (const part of candidate.content.parts) {
          if (
            part &&
            typeof part === "object" &&
            "text" in part &&
            typeof part.text === "string" &&
            part.text.trim()
          ) {
            return part.text.trim();
          }
        }
      }
    }
  }
  return "";
}

function safeParseQuestions(text: string): StudySmartQuestion[] | null {
  const cleaned = text
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/, "")
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as { questions?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.questions)) return null;

    const questions = parsed.questions
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const record = item as Partial<StudySmartQuestion>;
        const prompt = String(record.prompt ?? "").trim();
        const options = Array.isArray(record.options)
          ? record.options.map((option) => String(option).trim()).filter(Boolean).slice(0, 4)
          : [];
        const correctIndex = Number(record.correctIndex);
        const rationale = String(record.rationale ?? "").trim();

        if (!prompt || options.length !== 4 || !Number.isInteger(correctIndex)) return null;
        if (correctIndex < 0 || correctIndex > 3) return null;
        if (!rationale) return null;

        return {
          prompt,
          options,
          correctIndex,
          rationale,
        };
      })
      .filter((item): item is StudySmartQuestion => Boolean(item))
      .slice(0, 8);

    return questions.length ? questions : null;
  } catch {
    return null;
  }
}

function buildFallbackQuestions(topicName: string, notesText: string): StudySmartQuestion[] {
  const lines = notesText
    .split(/\n+/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .filter(Boolean)
    .filter((line) => !/^infer a likely topic/i.test(line));

  const concepts = Array.from(
    new Set(
      lines.filter((line) => {
        if (line.length < 5 || line.length > 80) return false;
        if (/[.!?]$/.test(line)) return false;
        const words = line.split(/\s+/).length;
        return words >= 1 && words <= 8;
      }),
    ),
  ).slice(0, 6);

  const primary = concepts[0] ?? topicName;
  const secondary = concepts[1] ?? "Key details";
  const tertiary = concepts[2] ?? "Examples";

  return [
    {
      prompt: `Which part of ${topicName} should you study first?`,
      options: [primary, "Unrelated details", "Memorizing every line first", "Skipping the foundations"],
      correctIndex: 0,
      rationale: `Start with ${primary} because it anchors the rest of the material. Once the foundation is clear, the remaining sections become easier to organize and remember.`,
    },
    {
      prompt: `What kind of information should be pulled from the ${secondary} section?`,
      options: [
        "Definitions, repeated facts, or important details",
        "Only decorative examples",
        "Only unrelated background stories",
        "Nothing worth revising",
      ],
      correctIndex: 0,
      rationale: `${secondary} should give you the facts, explanations, or repeated details that support the main topic. Those are the items most likely to matter for class understanding and review.`,
    },
    {
      prompt: `Why does the ${tertiary} section matter during revision?`,
      options: [
        "It helps connect ideas to applications or examples",
        "It replaces the need to understand the topic",
        "It only matters if the lecture was optional",
        "It should be ignored during review",
      ],
      correctIndex: 0,
      rationale: `Examples make the concept easier to recall and explain. They help you move beyond memorization into understanding how the idea actually works in context.`,
    },
    {
      prompt: `What is the best way to use a StudySmart question after answering it?`,
      options: [
        "Read the explanation and revisit the weak section if needed",
        "Ignore the result and move on immediately",
        "Memorize only the option number",
        "Skip any review after answering",
      ],
      correctIndex: 0,
      rationale: `The value is in the feedback after each question. Use the explanation to confirm why the answer is right and then revisit any weak area before continuing.`,
    },
  ];
}

export async function POST(request: Request) {
  try {
    const user = await getCurrentUserFromCookieHeader(request.headers.get("cookie"));
    const body = (await request.json()) as { subjectId?: string };
    const subjectId = body.subjectId?.trim() ?? "";

    if (!subjectId) {
      return NextResponse.json({ error: "subjectId is required." }, { status: 400 });
    }

    const subject = await findSubjectById(subjectId);
    if (!subject) {
      return NextResponse.json({ error: "Subject not found." }, { status: 404 });
    }

    if (subject.userId && subject.userId !== user?.id) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }

    const rawNotes = subject.notesText?.trim() ?? "";
    const explanation = subject.explanation?.trim() ?? "";
    const sourceMaterial = looksSyntheticNotesText(rawNotes)
      ? explanation || rawNotes
      : [rawNotes, explanation].filter(Boolean).join("\n\n");
    const fallback = buildFallbackQuestions(subject.topicName, sourceMaterial);

    if (!GEMINI_API_KEY || !sourceMaterial) {
      return NextResponse.json({ questions: fallback });
    }

    const prompt = [
      "You are lerna.ai building StudySmart multiple choice questions.",
      "Return ONLY valid JSON in this exact shape:",
      "{",
      '  "questions": [',
      '    {"prompt":"...", "options":["...","...","...","..."], "correctIndex":0, "rationale":"2-4 sentence explanation"}',
      "  ]",
      "}",
      "Rules:",
      "- Generate 6 to 8 multiple choice questions directly from the uploaded study material.",
      "- Each question must test a real concept, section, definition, process, example, or relationship from the content.",
      "- Each question must have exactly 4 answer options.",
      "- Only one answer can be correct.",
      "- Make distractors plausible, not silly.",
      "- rationale must be short: 2 to 4 sentences explaining why the correct answer is correct.",
      "- Do not mention option letters in the rationale.",
      "- Keep questions clear and student-friendly.",
      "",
      `TOPIC: ${subject.topicName}`,
      "",
      "SOURCE MATERIAL:",
      sourceMaterial.slice(0, 24000),
    ].join("\n");

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          GEMINI_MODEL,
        )}:generateContent`,
        {
          method: "POST",
          headers: {
            "x-goog-api-key": GEMINI_API_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.4,
              maxOutputTokens: 2400,
            },
          }),
          signal: controller.signal,
        },
      );
      clearTimeout(timeoutId);

      if (response.ok) {
        const raw = await response.json();
        const parsed = safeParseQuestions(extractText(raw));
        if (parsed?.length) {
          return NextResponse.json({ questions: parsed });
        }
      }
    } catch {
      // fall through to fallback
    }

    return NextResponse.json({ questions: fallback });
  } catch {
    return NextResponse.json({ error: "Failed to generate StudySmart questions." }, { status: 500 });
  }
}
