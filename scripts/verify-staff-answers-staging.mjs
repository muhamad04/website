/**
 * Hosted staging verification for trusted-staff answer review and regrading.
 *
 * The script creates its own teacher and students, a temporary grade, three
 * assessments and four attempts, exercises every new RPC and removes everything
 * again. It refuses to run against production.
 *
 * Usage:
 *
 *   node scripts/verify-staff-answers-staging.mjs <path-to-staging.env>
 *
 * The env file needs:
 *
 *   NEXT_PUBLIC_SUPABASE_URL
 *   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
 *   SUPABASE_SERVICE_ROLE_KEY
 */
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const STAGING_REF = "jrgcqkzlutajybfkmgix";
const PRODUCTION_REF = "nqnzkruxrslcfieaykbw";
const envPath = process.argv[2] ?? process.env.STAFF_ENV_FILE;

if (!envPath) {
  console.error(
    "Usage: node scripts/verify-staff-answers-staging.mjs <path-to-staging.env>",
  );
  process.exit(1);
}

const env = {};
for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (match) env[match[1]] = match[2].trim();
}

const url = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
const publishable = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

if (!url || !serviceKey || !publishable) {
  console.error("Missing Supabase env vars in", envPath);
  process.exit(1);
}

const host = new URL(url).host;
if (!host.startsWith(`${STAGING_REF}.`) || host.includes(PRODUCTION_REF)) {
  console.error(
    `Refusing to run: ${host} is not the disposable staging project ${STAGING_REF}.`,
  );
  process.exit(1);
}

const admin = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

console.log(`Verifying staff answer review on staging ${host}\n`);

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
}

function describe(value) {
  return JSON.stringify(value)?.slice(0, 300) ?? "null";
}

async function expectError(name, promise, expected) {
  const { data, error } = await promise;
  const message = error?.message ?? "";
  check(
    name,
    Boolean(error) && message.includes(expected),
    error ? message : `no error, data=${describe(data)}`,
  );
}

const short = (value) => String(value).slice(0, 8);

const created = {
  users: [],
  assessments: [],
  grades: [],
};

async function createUser(kind, gradeId) {
  const role = kind === "teacher" ? "teacher" : "student";
  const studentNumber =
    role === "student"
      ? `STG-${kind}-${Date.now()}-${short(crypto.randomUUID())}`
      : null;
  const email =
    role === "student"
      ? `student-${studentNumber.toLowerCase()}@accounts.internal`
      : `staging-${kind}-${Date.now()}-${short(crypto.randomUUID())}@material.test`;
  const password = `Tmp!${crypto.randomUUID()}`;

  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    app_metadata: {
      app_role: role,
      ...(studentNumber
        ? { student_number: studentNumber, contact_email: null }
        : {}),
    },
    user_metadata: { full_name_en: `Staging ${kind}` },
  });

  if (error || !data.user) {
    throw new Error(`createUser ${kind} failed: ${error?.message}`);
  }

  created.users.push(data.user.id);

  const { error: profileError } = await admin.from("profiles").upsert(
    {
      id: data.user.id,
      role,
      full_name_en: `Staging ${kind}`,
      email: role === "student" ? null : email,
      grade_id: role === "student" ? gradeId : null,
      class_id: null,
      student_number: studentNumber,
      is_active: true,
    },
    { onConflict: "id" },
  );

  if (profileError) {
    throw new Error(`profile upsert ${kind} failed: ${profileError.message}`);
  }

  const client = createClient(url, publishable, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error: signInError } = await client.auth.signInWithPassword({
    email,
    password,
  });

  if (signInError) {
    throw new Error(`sign-in ${kind} failed: ${signInError.message}`);
  }

  return { client, id: data.user.id, email };
}

async function createAssessment(overrides) {
  const { data, error } = await admin
    .from("assessments")
    .insert({
      type: "quiz",
      title_en: "Staging staff review quiz",
      title_ar: "اختبار المراجعة",
      instructions_en: "Staging verification only.",
      instructions_ar: "للتحقق فقط.",
      time_limit_minutes: 60,
      results_visibility: "after_review",
      grading_mode: "mixed",
      allow_retakes: false,
      max_attempts: 1,
      is_published: true,
      ...overrides,
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(`assessment create failed: ${error?.message}`);
  }

  created.assessments.push(data.id);
  return data.id;
}

async function createSection(assessmentId, position = 0) {
  const { data, error } = await admin
    .from("assessment_sections")
    .insert({
      assessment_id: assessmentId,
      title_en: "Part one",
      title_ar: "الجزء الأول",
      position,
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(`section create failed: ${error?.message}`);
  }

  return data.id;
}

async function createQuestion(sectionId, overrides) {
  const { data, error } = await admin
    .from("questions")
    .insert({
      section_id: sectionId,
      type: "multiple_choice",
      prompt_en: "Question",
      prompt_ar: "سؤال",
      marks: 2,
      position: overrides.position ?? 0,
      grading_method: "automatic",
      is_required: true,
      ...overrides,
    })
    .select("id")
    .single();

  if (error || !data) {
    throw new Error(`question create failed: ${error?.message}`);
  }

  return data.id;
}

async function addOptions(questionId, options, correctIndex) {
  const rows = options.map((text, index) => ({
    question_id: questionId,
    label: String.fromCharCode(65 + index),
    text_en: text,
    is_correct: index === correctIndex,
    position: index,
  }));
  const { data, error } = await admin
    .from("question_options")
    .insert(rows)
    .select("id, is_correct, position");
  if (error) throw new Error(`options create failed: ${error.message}`);
  return data.slice().sort((a, b) => a.position - b.position);
}

async function addPairs(questionId, pairs) {
  const rows = pairs.map((pair, index) => ({
    question_id: questionId,
    left_text_en: pair.left,
    right_text_en: pair.right,
    right_key: crypto.randomUUID(),
    position: index,
  }));
  const { data, error } = await admin
    .from("matching_pairs")
    .insert(rows)
    .select("id, right_key, position");
  if (error) throw new Error(`pairs create failed: ${error.message}`);
  return data.slice().sort((a, b) => a.position - b.position);
}

async function startAttempt(client, assessmentId) {
  const { data, error } = await client.rpc("student_start_attempt", {
    p_assessment_id: assessmentId,
  });
  if (error || !data?.attempt_id) {
    throw new Error(`start attempt failed: ${error?.message}`);
  }
  return data.attempt_id;
}

async function finalizeAttempt(attemptId, results) {
  const { data, error } = await admin.rpc("finalize_attempt", {
    p_attempt_id: attemptId,
    p_results: results,
  });
  if (error) throw new Error(`finalize failed: ${error.message}`);
  return data;
}

async function answerIdFor(attemptId, questionId) {
  const { data, error } = await admin
    .from("answers")
    .select("id")
    .eq("attempt_id", attemptId)
    .eq("question_id", questionId)
    .single();
  if (error || !data) {
    throw new Error(`answer lookup failed: ${error?.message}`);
  }
  return data.id;
}

async function attemptRow(attemptId) {
  const { data, error } = await admin
    .from("attempts")
    .select(
      "id, assessment_id, status, score, max_score, percentage, submitted_at, submission_reason, started_at, expires_at, manual_review_status",
    )
    .eq("id", attemptId)
    .single();
  if (error || !data) throw new Error(`attempt lookup failed: ${error?.message}`);
  return data;
}

function questionFromPayload(payload, questionId) {
  for (const section of payload?.sections ?? []) {
    for (const question of section.questions ?? []) {
      if (question.id === questionId) return question;
    }
  }
  return null;
}

function answerFromReview(review, questionId) {
  return questionFromPayload(review, questionId)?.answer ?? null;
}

function hasStoredKey(payload) {
  const json = JSON.stringify(payload);
  return (
    json.includes("correct_answer") ||
    json.includes("explanation_en") ||
    json.includes("explanation_ar") ||
    json.includes("right_key")
  );
}

async function run() {
  // ---------------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------------
  const { data: grades, error: gradeError } = await admin
    .from("grades")
    .select("id, name_en")
    .eq("is_active", true)
    .order("sort_order", { ascending: true })
    .limit(1);

  if (gradeError || !grades?.length) {
    throw new Error("need an active grade to run the staging suite");
  }

  const gradeId = grades[0].id;
  const teacher = await createUser("teacher");
  const studentA = await createUser("student", gradeId);
  const studentB = await createUser("student", gradeId);

  const mainAssessment = await createAssessment({
    grade_id: gradeId,
    title_en: "Staging staff review quiz",
    grading_mode: "mixed",
    results_visibility: "after_review",
    randomize_option_order: true,
    randomize_question_order: true,
  });
  const section = await createSection(mainAssessment);

  const mcq = await createQuestion(section, {
    position: 0,
    prompt_en: "Choose the correct option",
  });
  const mcqOptions = await addOptions(
    mcq,
    ["Wrong option", "Right option", "Third option", "Fourth option"],
    1,
  );

  const tf = await createQuestion(section, {
    type: "true_false",
    position: 1,
    prompt_en: "The sky is blue",
    correct_answer: { value: true },
  });

  const matching = await createQuestion(section, {
    type: "matching",
    position: 2,
    marks: 3,
    prompt_en: "Match the pairs",
  });
  const pairs = await addPairs(matching, [
    { left: "A", right: "X" },
    { left: "B", right: "Y" },
  ]);

  const shortAnswer = await createQuestion(section, {
    type: "short_answer",
    position: 3,
    prompt_en: "One word",
    correct_answer: { accepted: ["photosynthesis"], caseSensitive: false },
  });

  const rewrite = await createQuestion(section, {
    type: "rewrite",
    position: 4,
    prompt_en: "Rewrite the sentence",
    correct_answer: { accepted: ["the cat sat"], caseSensitive: false },
  });

  const findMistake = await createQuestion(section, {
    type: "find_the_mistake",
    position: 5,
    prompt_en: "Find the mistake",
    correct_answer: { accepted: ["goes"], caseSensitive: false },
  });

  const essay = await createQuestion(section, {
    type: "essay",
    position: 6,
    marks: 6,
    grading_method: "manual",
    prompt_en: "Write an essay",
  });

  const paragraph = await createQuestion(section, {
    type: "paragraph",
    position: 7,
    marks: 4,
    grading_method: "manual",
    prompt_en: "Write a paragraph",
  });

  const fileUpload = await createQuestion(section, {
    type: "file_upload",
    position: 8,
    marks: 3,
    grading_method: "manual",
    prompt_en: "Upload a file",
  });

  const otherAssessment = await createAssessment({
    grade_id: gradeId,
    title_en: "Staging scope check",
    grading_mode: "automatic",
    results_visibility: "immediately",
  });
  const otherSection = await createSection(otherAssessment);
  const otherMcq = await createQuestion(otherSection, {
    position: 0,
    prompt_en: "Scope question",
  });
  const otherOptions = await addOptions(otherMcq, ["No", "Yes"], 1);

  const hiddenAssessment = await createAssessment({
    grade_id: gradeId,
    title_en: "Staging hidden results check",
    grading_mode: "automatic",
    results_visibility: "hidden",
  });
  const hiddenSection = await createSection(hiddenAssessment);
  const hiddenMcq = await createQuestion(hiddenSection, {
    position: 0,
    prompt_en: "Hidden question",
  });
  const hiddenOptions = await addOptions(hiddenMcq, ["No", "Yes"], 1);

  // ---------------------------------------------------------------------------
  // Student attempts
  // ---------------------------------------------------------------------------
  const attemptA = await startAttempt(studentA.client, mainAssessment);
  const attemptB = await startAttempt(studentB.client, mainAssessment);
  const attemptOther = await startAttempt(studentB.client, otherAssessment);
  const attemptHidden = await startAttempt(studentA.client, hiddenAssessment);

  const answerRowsA = [
    {
      attempt_id: attemptA,
      question_id: mcq,
      response: { selectedOptionId: mcqOptions[1].id },
    },
    { attempt_id: attemptA, question_id: tf, response: { value: true } },
    {
      attempt_id: attemptA,
      question_id: matching,
      response: {
        pairs: Object.fromEntries(pairs.map((pair) => [pair.id, pair.right_key])),
      },
    },
    {
      attempt_id: attemptA,
      question_id: shortAnswer,
      response: { text: "Photosynthesis" },
    },
    {
      attempt_id: attemptA,
      question_id: rewrite,
      response: { text: "the cat sat" },
    },
    {
      attempt_id: attemptA,
      question_id: findMistake,
      response: { text: "goes" },
    },
    {
      attempt_id: attemptA,
      question_id: essay,
      response: { text: "First essay" },
    },
    {
      attempt_id: attemptA,
      question_id: paragraph,
      response: { text: "First paragraph" },
    },
    {
      attempt_id: attemptA,
      question_id: fileUpload,
      response: {},
      file_path: `${studentA.id}/${attemptA}/answer.pdf`,
    },
  ];
  const { error: answersAError } = await studentA.client
    .from("answers")
    .insert(answerRowsA);
  if (answersAError) {
    throw new Error(`student A answers failed: ${answersAError.message}`);
  }

  const { error: answersBError } = await studentB.client.from("answers").insert([
    {
      attempt_id: attemptB,
      question_id: mcq,
      response: { selectedOptionId: mcqOptions[1].id },
    },
    {
      attempt_id: attemptB,
      question_id: essay,
      response: { text: "B essay" },
    },
  ]);
  if (answersBError) {
    throw new Error(`student B answers failed: ${answersBError.message}`);
  }

  const { error: otherAnswerError } = await studentB.client
    .from("answers")
    .insert({
      attempt_id: attemptOther,
      question_id: otherMcq,
      response: { selectedOptionId: otherOptions[1].id },
    });
  if (otherAnswerError) {
    throw new Error(`other answer failed: ${otherAnswerError.message}`);
  }

  const { error: hiddenAnswerError } = await studentA.client
    .from("answers")
    .insert({
      attempt_id: attemptHidden,
      question_id: hiddenMcq,
      response: { selectedOptionId: hiddenOptions[1].id },
    });
  if (hiddenAnswerError) {
    throw new Error(`hidden answer failed: ${hiddenAnswerError.message}`);
  }

  const autoResults = [
    { question_id: mcq, marks_awarded: 2, is_correct: true },
    { question_id: tf, marks_awarded: 2, is_correct: true },
    { question_id: matching, marks_awarded: 3, is_correct: true },
    { question_id: shortAnswer, marks_awarded: 2, is_correct: true },
    { question_id: rewrite, marks_awarded: 2, is_correct: true },
    { question_id: findMistake, marks_awarded: 2, is_correct: true },
  ];

  await finalizeAttempt(attemptA, autoResults);
  await finalizeAttempt(attemptB, [
    { question_id: mcq, marks_awarded: 2, is_correct: true },
  ]);
  await finalizeAttempt(attemptOther, [
    { question_id: otherMcq, marks_awarded: 2, is_correct: true },
  ]);
  await finalizeAttempt(attemptHidden, [
    { question_id: hiddenMcq, marks_awarded: 2, is_correct: true },
  ]);

  const essayAnswerA = await answerIdFor(attemptA, essay);
  const paragraphAnswerA = await answerIdFor(attemptA, paragraph);
  const fileAnswerA = await answerIdFor(attemptA, fileUpload);
  const essayAnswerB = await answerIdFor(attemptB, essay);

  const gradeA = await teacher.client.rpc("teacher_grade_attempt", {
    p_attempt_id: attemptA,
    p_grades: [
      {
        answer_id: essayAnswerA,
        marks_awarded: 4,
        feedback_en: "Essay feedback",
      },
      {
        answer_id: paragraphAnswerA,
        marks_awarded: 3,
        feedback_en: "Paragraph feedback",
      },
      {
        answer_id: fileAnswerA,
        marks_awarded: 3,
        feedback_en: "File feedback",
      },
    ],
  });
  if (gradeA.error) throw new Error(`grade A failed: ${gradeA.error.message}`);

  const gradeB = await teacher.client.rpc("teacher_grade_attempt", {
    p_attempt_id: attemptB,
    p_grades: [
      { answer_id: essayAnswerB, marks_awarded: 5, feedback_en: "B feedback" },
    ],
  });
  if (gradeB.error) throw new Error(`grade B failed: ${gradeB.error.message}`);

  const initialA = await attemptRow(attemptA);
  const initialB = await attemptRow(attemptB);
  const initialOther = await attemptRow(attemptOther);
  const initialHidden = await attemptRow(attemptHidden);

  check(
    "fixture attempts are graded with mixed automatic and manual marks",
    initialA.status === "graded" &&
      Number(initialA.score) === 23 &&
      Number(initialA.max_score) === 26 &&
      initialB.status === "graded" &&
      Number(initialB.score) === 7,
    `A=${initialA.score}/${initialA.max_score} B=${initialB.score}`,
  );

  // ---------------------------------------------------------------------------
  // Staff review payload
  // ---------------------------------------------------------------------------
  const review = await teacher.client.rpc("staff_attempt_review_payload", {
    p_attempt_id: attemptA,
  });
  check(
    "staff can open the review payload for a completed attempt",
    !review.error && review.data?.attempt?.id === attemptA,
    review.error?.message ?? describe(review.data?.attempt),
  );

  const reviewData = review.data ?? {};
  const allQuestions = (reviewData.sections ?? []).flatMap(
    (section) => section.questions ?? [],
  );
  const autoAnswer = answerFromReview(reviewData, mcq);
  const essayAnswer = answerFromReview(reviewData, essay);
  const fileAnswer = answerFromReview(reviewData, fileUpload);

  check(
    "staff payload contains every supported question and answer",
    allQuestions.length === 9 &&
      allQuestions.every((question) => question.answer !== null),
    `${allQuestions.length} question(s)`,
  );
  check(
    "staff can see automatic keys and manual marks side by side",
    questionFromPayload(reviewData, mcq)?.options?.some(
      (option) => option.is_correct === true,
    ) === true &&
      Number(autoAnswer?.marks_awarded) === 2 &&
      Number(essayAnswer?.marks_awarded) === 4 &&
      essayAnswer?.feedback_en === "Essay feedback" &&
      Number(fileAnswer?.marks_awarded) === 3,
    describe({ autoAnswer, essayAnswer, fileAnswer }),
  );
  check(
    "opening the review records an answer-viewed audit event",
    (reviewData.history ?? []).some(
      (event) =>
        event.action === "attempt_answer_viewed" &&
        event.detail?.attempt_id === attemptA,
    ),
    `${(reviewData.history ?? []).length} history row(s)`,
  );

  // ---------------------------------------------------------------------------
  // Student visibility
  // ---------------------------------------------------------------------------
  await expectError(
    "a student cannot call the staff review payload",
    studentA.client.rpc("staff_attempt_review_payload", {
      p_attempt_id: attemptA,
    }),
    "not_authorized",
  );

  const studentPayload = await studentA.client.rpc(
    "get_student_assessment_payload",
    { p_assessment_id: mainAssessment, p_seed: "staging-seed" },
  );
  const studentResult = await studentA.client.rpc("student_attempt_result", {
    p_attempt_id: attemptA,
  });
  check(
    "student assessment and result payloads never contain stored keys",
    !studentPayload.error &&
      !studentResult.error &&
      !hasStoredKey(studentPayload.data) &&
      !hasStoredKey(studentResult.data),
    studentPayload.error?.message ??
      studentResult.error?.message ??
      "no key fields",
  );

  const hiddenResult = await studentA.client.rpc("student_attempt_result", {
    p_attempt_id: attemptHidden,
  });
  const { data: hiddenAnswers } = await studentA.client
    .from("answers")
    .select("id")
    .eq("attempt_id", attemptHidden);
  check(
    "hidden-result assessments stay hidden from the student",
    !hiddenResult.error &&
      hiddenResult.data?.visible === false &&
      hiddenResult.data?.score === undefined &&
      (hiddenAnswers ?? []).length === 0,
    hiddenResult.error?.message ??
      describe({ visible: hiddenResult.data?.visible, rows: hiddenAnswers?.length }),
  );

  // ---------------------------------------------------------------------------
  // Randomised options still map to the correct option id
  // ---------------------------------------------------------------------------
  const seedPayloads = await Promise.all(
    ["seed-a", "seed-b", "seed-c", "seed-d"].map((seed) =>
      studentA.client.rpc("get_student_assessment_payload", {
        p_assessment_id: mainAssessment,
        p_seed: seed,
      }),
    ),
  );
  const orders = seedPayloads.map((result) => {
    const question = questionFromPayload(result.data, mcq);
    return (question?.options ?? []).map((option) => option.id).join(",");
  });
  const correctTextOption = questionFromPayload(
    seedPayloads[0].data,
    mcq,
  )?.options?.find((option) => option.text_en === "Right option");
  check(
    "randomised option order changes with the seed and keeps option ids",
    seedPayloads.every((result) => !result.error) &&
      new Set(orders).size > 1 &&
      correctTextOption?.id === mcqOptions[1].id,
    describe({ distinctOrders: new Set(orders).size, correctTextOption }),
  );
  check(
    "a randomised correct option still grades as correct",
    Number(autoAnswer?.marks_awarded) === 2,
    describe(autoAnswer),
  );

  // ---------------------------------------------------------------------------
  // Staff answer editing, all types
  // ---------------------------------------------------------------------------
  const submittedAtBefore = initialA.submitted_at;

  const edit = (questionId, response, extra = {}) =>
    teacher.client.rpc("staff_edit_answer", {
      p_attempt_id: attemptA,
      p_question_id: questionId,
      p_response: response,
      p_reason: "staging verification edit",
      ...extra,
    });

  const mcqWrong = await edit(mcq, { selectedOptionId: mcqOptions[0].id });
  const mcqRight = await edit(mcq, { selectedOptionId: mcqOptions[1].id });
  check(
    "staff can edit a multiple-choice answer and rescore it",
    !mcqWrong.error &&
      Number(mcqWrong.data?.marks_awarded) === 0 &&
      !mcqRight.error &&
      Number(mcqRight.data?.marks_awarded) === 2,
    mcqWrong.error?.message ?? mcqRight.error?.message ?? "scored 0 then 2",
  );

  const tfWrong = await edit(tf, { value: false });
  const tfRight = await edit(tf, { value: true });
  check(
    "staff can edit a true/false answer and rescore it",
    !tfWrong.error &&
      Number(tfWrong.data?.marks_awarded) === 0 &&
      !tfRight.error &&
      Number(tfRight.data?.marks_awarded) === 2,
    tfWrong.error?.message ?? tfRight.error?.message ?? "scored 0 then 2",
  );

  const swappedPairs = {
    pairs: {
      [pairs[0].id]: pairs[1].right_key,
      [pairs[1].id]: pairs[0].right_key,
    },
  };
  const matchingWrong = await edit(matching, swappedPairs);
  const matchingRight = await edit(matching, {
    pairs: Object.fromEntries(pairs.map((pair) => [pair.id, pair.right_key])),
  });
  check(
    "staff can edit a matching answer and rescore it",
    !matchingWrong.error &&
      Number(matchingWrong.data?.marks_awarded) === 0 &&
      !matchingRight.error &&
      Number(matchingRight.data?.marks_awarded) === 3,
    matchingWrong.error?.message ?? matchingRight.error?.message ?? "scored 0 then 3",
  );

  const shortWrong = await edit(shortAnswer, { text: "respiration" });
  const shortRight = await edit(shortAnswer, { text: "Photosynthesis" });
  check(
    "staff can edit a short-answer response and rescore it",
    !shortWrong.error &&
      Number(shortWrong.data?.marks_awarded) === 0 &&
      !shortRight.error &&
      Number(shortRight.data?.marks_awarded) === 2,
    shortWrong.error?.message ?? shortRight.error?.message ?? "scored 0 then 2",
  );

  const rewriteWrong = await edit(rewrite, { text: "the dog sat" });
  const rewriteRight = await edit(rewrite, { text: "the cat sat" });
  check(
    "staff can edit a rewrite response and rescore it",
    !rewriteWrong.error &&
      Number(rewriteWrong.data?.marks_awarded) === 0 &&
      !rewriteRight.error &&
      Number(rewriteRight.data?.marks_awarded) === 2,
    rewriteWrong.error?.message ?? rewriteRight.error?.message ?? "scored 0 then 2",
  );

  const findWrong = await edit(findMistake, { text: "go" });
  const findRight = await edit(findMistake, { text: "goes" });
  check(
    "staff can edit a find-the-mistake response and rescore it",
    !findWrong.error &&
      Number(findWrong.data?.marks_awarded) === 0 &&
      !findRight.error &&
      Number(findRight.data?.marks_awarded) === 2,
    findWrong.error?.message ?? findRight.error?.message ?? "scored 0 then 2",
  );

  const essayEdit = await edit(essay, { text: "Edited essay" });
  const paragraphEdit = await edit(paragraph, { text: "Edited paragraph" });
  check(
    "staff can edit essay and paragraph answers without changing manual marks",
    !essayEdit.error &&
      Number(essayEdit.data?.marks_awarded) === 4 &&
      !paragraphEdit.error &&
      Number(paragraphEdit.data?.marks_awarded) === 3,
    essayEdit.error?.message ??
      paragraphEdit.error?.message ??
      "manual marks preserved",
  );

  const replacementPath = `${studentA.id}/${attemptA}/replacement.pdf`;
  const fileEdit = await edit(
    fileUpload,
    {},
    { p_file_path: replacementPath, p_clear_file: false },
  );
  const fileClear = await edit(
    fileUpload,
    {},
    { p_clear_file: true },
  );
  check(
    "staff can replace and clear a file answer without changing its mark",
    !fileEdit.error &&
      fileEdit.data?.file_path === replacementPath &&
      Number(fileEdit.data?.marks_awarded) === 3 &&
      !fileClear.error &&
      fileClear.data?.file_path === null &&
      Number(fileClear.data?.marks_awarded) === 3,
    fileEdit.error?.message ?? fileClear.error?.message ?? "path updated and cleared",
  );

  await edit(fileUpload, {}, { p_file_path: replacementPath });

  await expectError(
    "staff cannot point a file answer at another student's folder",
    edit(fileUpload, {}, {
      p_file_path: `${studentB.id}/${attemptA}/replacement.pdf`,
    }),
    "invalid_file_path",
  );
  await expectError(
    "staff cannot use path traversal in a file answer",
    edit(fileUpload, {}, {
      p_file_path: `${studentA.id}/${attemptA}/../secret.pdf`,
    }),
    "invalid_file_path",
  );
  await expectError(
    "staff cannot use nested or backslash file paths",
    edit(fileUpload, {}, {
      p_file_path: `${studentA.id}/${attemptA}/sub/replacement.pdf`,
    }),
    "invalid_file_path",
  );
  await expectError(
    "staff cannot edit a question from another assessment through this attempt",
    edit(otherMcq, { selectedOptionId: otherOptions[0].id }),
    "question_not_in_attempt",
  );
  await expectError(
    "staff cannot select an option that belongs to another question",
    edit(mcq, { selectedOptionId: otherOptions[0].id }),
    "invalid_answer_response",
  );

  const afterEdits = await attemptRow(attemptA);
  check(
    "editing an answer preserves submission time, timer and submission reason",
    afterEdits.submitted_at === submittedAtBefore &&
      afterEdits.started_at === initialA.started_at &&
      afterEdits.expires_at === initialA.expires_at &&
      afterEdits.submission_reason === initialA.submission_reason,
    describe({
      submitted_at: afterEdits.submitted_at,
      reason: afterEdits.submission_reason,
    }),
  );

  const reviewAfterEdits = await teacher.client.rpc(
    "staff_attempt_review_payload",
    { p_attempt_id: attemptA },
  );
  const mcqOriginal = answerFromReview(reviewAfterEdits.data, mcq);
  const essayOriginal = answerFromReview(reviewAfterEdits.data, essay);
  check(
    "the first staff edit snapshots the original answer and mark",
    mcqOriginal?.original_response?.selectedOptionId === mcqOptions[1].id &&
      Number(mcqOriginal?.original_marks_awarded) === 2 &&
      essayOriginal?.original_response?.text === "First essay" &&
      Number(essayOriginal?.original_marks_awarded) === 4 &&
      Boolean(mcqOriginal?.staff_edited_at),
    describe({ mcqOriginal, essayOriginal }),
  );

  const { data: editEvents } = await admin
    .from("assessment_admin_events")
    .select("action, detail")
    .eq("assessment_id", mainAssessment)
    .eq("action", "attempt_answer_edited");
  const mcqEditEvents = (editEvents ?? []).filter(
    (event) => event.detail?.question_id === mcq,
  );
  const mcqWrongEvent = mcqEditEvents.find(
    (event) =>
      Number(event.detail?.old_score) === 2 &&
      Number(event.detail?.new_score) === 0,
  );
  const mcqRightEvent = mcqEditEvents.find(
    (event) =>
      Number(event.detail?.old_score) === 0 &&
      Number(event.detail?.new_score) === 2,
  );
  check(
    "answer edits audit old and new values plus every score change",
    Boolean(mcqWrongEvent) &&
      mcqWrongEvent.detail?.old_response?.selectedOptionId ===
        mcqOptions[1].id &&
      mcqWrongEvent.detail?.new_response?.selectedOptionId ===
        mcqOptions[0].id &&
      Boolean(mcqRightEvent) &&
      mcqRightEvent.detail?.old_response?.selectedOptionId ===
        mcqOptions[0].id &&
      mcqRightEvent.detail?.new_response?.selectedOptionId ===
        mcqOptions[1].id &&
      mcqWrongEvent.detail?.reason === "staging verification edit",
    describe({ mcqWrongEvent: mcqWrongEvent?.detail, mcqRightEvent: mcqRightEvent?.detail }),
  );

  // ---------------------------------------------------------------------------
  // Answer-key correction and impact
  // ---------------------------------------------------------------------------
  const keyChange = await teacher.client.rpc("staff_update_answer_key", {
    p_question_id: mcq,
    p_correct_option_id: mcqOptions[0].id,
    p_reason: "staging key correction",
  });
  const afterKeyChange = await attemptRow(attemptA);
  check(
    "correcting an MCQ key reports affected attempts and does not auto-regrade",
    !keyChange.error &&
      Number(keyChange.data?.affected_attempts) === 2 &&
      Number(keyChange.data?.completed_attempts) === 2 &&
      Number(afterKeyChange.score) === Number(initialA.score),
    keyChange.error?.message ??
      describe({ key: keyChange.data, score: afterKeyChange.score }),
  );

  const impact = await teacher.client.rpc("staff_answer_key_impact", {
    p_question_id: mcq,
  });
  check(
    "the key-impact view lists the affected attempts and key history",
    !impact.error &&
      Number(impact.data?.affected_attempts) === 2 &&
      (impact.data?.attempts ?? []).length === 2 &&
      (impact.data?.history ?? []).some(
        (event) =>
          event.action === "question_answer_key_changed" &&
          event.detail?.old_correct_option_id === mcqOptions[1].id &&
          event.detail?.new_correct_option_id === mcqOptions[0].id,
      ),
    impact.error?.message ?? describe(impact.data),
  );

  const regradeA = await teacher.client.rpc("staff_regrade_attempt", {
    p_attempt_id: attemptA,
    p_reason: "staging one-attempt regrade",
  });
  check(
    "one-attempt regrading rescales automatic marks after a key change",
    !regradeA.error &&
      Number(regradeA.data?.score) === 21 &&
      Number(regradeA.data?.max_score) === 26,
    regradeA.error?.message ?? describe(regradeA.data),
  );

  const regradeAAgain = await teacher.client.rpc("staff_regrade_attempt", {
    p_attempt_id: attemptA,
    p_reason: "staging repeated regrade",
  });
  check(
    "repeated one-attempt regrading is idempotent",
    !regradeAAgain.error &&
      Number(regradeAAgain.data?.score) === 21 &&
      Number(regradeAAgain.data?.max_score) === 26,
    regradeAAgain.error?.message ?? describe(regradeAAgain.data),
  );

  const affectedMcq = await teacher.client.rpc(
    "staff_regrade_question_attempts",
    { p_question_id: mcq, p_reason: "staging affected regrade" },
  );
  const afterAffectedMcq = await attemptRow(attemptB);
  check(
    "affected-attempt regrading updates every attempt that answered the question",
    !affectedMcq.error &&
      Number(affectedMcq.data?.attempt_count) === 2 &&
      (affectedMcq.data?.attempt_ids ?? []).includes(attemptA) &&
      (affectedMcq.data?.attempt_ids ?? []).includes(attemptB) &&
      !(affectedMcq.data?.attempt_ids ?? []).includes(attemptOther) &&
      Number(afterAffectedMcq.score) === 5,
    affectedMcq.error?.message ??
      describe({ result: affectedMcq.data, bScore: afterAffectedMcq.score }),
  );

  const tfKey = await teacher.client.rpc("staff_update_answer_key", {
    p_question_id: tf,
    p_correct_answer: { value: false },
    p_reason: "staging true/false key correction",
  });
  const tfRegrade = await teacher.client.rpc(
    "staff_regrade_question_attempts",
    { p_question_id: tf, p_reason: "staging true/false regrade" },
  );
  check(
    "true/false key correction and affected regrading work",
    !tfKey.error &&
      Number(tfKey.data?.affected_attempts) === 1 &&
      !tfRegrade.error &&
      Number(tfRegrade.data?.attempt_count) === 1,
    tfKey.error?.message ?? tfRegrade.error?.message ?? "ok",
  );

  const matchingKey = await teacher.client.rpc("staff_update_answer_key", {
    p_question_id: matching,
    p_correct_answer: swappedPairs,
    p_reason: "staging matching key correction",
  });
  const matchingRegrade = await teacher.client.rpc(
    "staff_regrade_question_attempts",
    { p_question_id: matching, p_reason: "staging matching regrade" },
  );
  check(
    "matching key correction and affected regrading work",
    !matchingKey.error &&
      Number(matchingKey.data?.affected_attempts) === 1 &&
      !matchingRegrade.error &&
      Number(matchingRegrade.data?.attempt_count) === 1,
    matchingKey.error?.message ?? matchingRegrade.error?.message ?? "ok",
  );

  for (const [questionId, accepted, label] of [
    [shortAnswer, ["respiration"], "short answer"],
    [rewrite, ["the dog sat"], "rewrite"],
    [findMistake, ["go"], "find-the-mistake"],
  ]) {
    const key = await teacher.client.rpc("staff_update_answer_key", {
      p_question_id: questionId,
      p_correct_answer: { accepted, caseSensitive: false },
      p_reason: `staging ${label} key correction`,
    });
    const regrade = await teacher.client.rpc(
      "staff_regrade_question_attempts",
      { p_question_id: questionId, p_reason: `staging ${label} regrade` },
    );
    check(
      `${label} accepted-answer key correction and regrading work`,
      !key.error &&
        Number(key.data?.affected_attempts) === 1 &&
        !regrade.error &&
        Number(regrade.data?.attempt_count) === 1,
      key.error?.message ?? regrade.error?.message ?? "ok",
    );
  }

  await expectError(
    "an unsupported question type cannot have a corrected key",
    teacher.client.rpc("staff_update_answer_key", {
      p_question_id: essay,
      p_correct_answer: { accepted: ["x"] },
      p_reason: "staging unsupported key",
    }),
    "answer_key_not_supported",
  );
  await expectError(
    "an option from another question is rejected as a key",
    teacher.client.rpc("staff_update_answer_key", {
      p_question_id: mcq,
      p_correct_option_id: otherOptions[0].id,
      p_reason: "staging invalid key",
    }),
    "answer_key_invalid",
  );

  const afterKeyRegrades = await attemptRow(attemptA);
  const reviewAfterRegrades = await teacher.client.rpc(
    "staff_attempt_review_payload",
    { p_attempt_id: attemptA },
  );
  const essayAfter = answerFromReview(reviewAfterRegrades.data, essay);
  const paragraphAfter = answerFromReview(reviewAfterRegrades.data, paragraph);
  const fileAfter = answerFromReview(reviewAfterRegrades.data, fileUpload);
  check(
    "regrading preserves manual marks, feedback and the attempt total",
    Number(afterKeyRegrades.score) === 10 &&
      Number(essayAfter?.marks_awarded) === 4 &&
      essayAfter?.feedback_en === "Essay feedback" &&
      Number(paragraphAfter?.marks_awarded) === 3 &&
      paragraphAfter?.feedback_en === "Paragraph feedback" &&
      Number(fileAfter?.marks_awarded) === 3 &&
      fileAfter?.feedback_en === "File feedback",
    describe({ score: afterKeyRegrades.score, essayAfter, paragraphAfter, fileAfter }),
  );

  const { data: keyEvents } = await admin
    .from("assessment_admin_events")
    .select("action, detail")
    .eq("assessment_id", mainAssessment)
    .eq("action", "question_answer_key_changed");
  check(
    "key changes audit the old and new key",
    (keyEvents ?? []).some(
      (event) =>
        event.detail?.question_id === mcq &&
        event.detail?.old_correct_option_id === mcqOptions[1].id &&
        event.detail?.new_correct_option_id === mcqOptions[0].id,
    ),
    `${(keyEvents ?? []).length} key event(s)`,
  );

  // ---------------------------------------------------------------------------
  // All-attempt regrading is scoped to one assessment
  // ---------------------------------------------------------------------------
  const allRegrade = await teacher.client.rpc("staff_regrade_all_attempts", {
    p_assessment_id: mainAssessment,
    p_reason: "staging all-attempt regrade",
  });
  const afterAllA = await attemptRow(attemptA);
  const afterAllB = await attemptRow(attemptB);
  const afterAllOther = await attemptRow(attemptOther);
  const afterAllHidden = await attemptRow(attemptHidden);
  check(
    "all-attempt regrading only touches the selected assessment",
    !allRegrade.error &&
      Number(allRegrade.data?.attempt_count) === 2 &&
      (allRegrade.data?.attempt_ids ?? []).includes(attemptA) &&
      (allRegrade.data?.attempt_ids ?? []).includes(attemptB) &&
      !(allRegrade.data?.attempt_ids ?? []).includes(attemptOther) &&
      !(allRegrade.data?.attempt_ids ?? []).includes(attemptHidden) &&
      Number(afterAllOther.score) === Number(initialOther.score) &&
      Number(afterAllHidden.score) === Number(initialHidden.score),
    allRegrade.error?.message ??
      describe({
        result: allRegrade.data,
        other: afterAllOther.score,
        hidden: afterAllHidden.score,
      }),
  );
  check(
    "all-attempt regrading keeps the expected scores and manual marks",
    Number(afterAllA.score) === 10 &&
      Number(afterAllB.score) === 5 &&
      Number(essayAfter?.marks_awarded) === 4,
    describe({ a: afterAllA.score, b: afterAllB.score }),
  );

  const allRegradeAgain = await teacher.client.rpc(
    "staff_regrade_all_attempts",
    { p_assessment_id: mainAssessment, p_reason: "staging repeated all regrade" },
  );
  const afterRepeatA = await attemptRow(attemptA);
  check(
    "repeated all-attempt regrading is idempotent",
    !allRegradeAgain.error &&
      Number(allRegradeAgain.data?.attempt_count) === 2 &&
      Number(afterRepeatA.score) === 10,
    allRegradeAgain.error?.message ?? describe(allRegradeAgain.data),
  );

  const { data: allEvents } = await admin
    .from("assessment_admin_events")
    .select("action, detail")
    .eq("assessment_id", mainAssessment)
    .eq("action", "assessment_attempts_regraded");
  const bulkEvent = (allEvents ?? []).find(
    (event) => event.detail?.scope !== "affected_question",
  );
  check(
    "all-attempt regrading audits every old and new score",
    Boolean(bulkEvent) &&
      Number(bulkEvent.detail?.attempt_count) === 2 &&
      Array.isArray(bulkEvent.detail?.changes) &&
      bulkEvent.detail.changes.length === 2 &&
      bulkEvent.detail.changes.every(
        (change) =>
          change.attempt_id &&
          change.old_score !== undefined &&
          change.new_score !== undefined,
      ),
    describe(bulkEvent?.detail),
  );

  // ---------------------------------------------------------------------------
  // Student write protection and audit hygiene
  // ---------------------------------------------------------------------------
  const studentEdit = await studentA.client
    .from("answers")
    .update({ response: { text: "hacked" } })
    .eq("id", essayAnswerA);
  const { data: essayStored } = await admin
    .from("answers")
    .select("response")
    .eq("id", essayAnswerA)
    .single();
  check(
    "students cannot edit an answer after submission",
    (studentEdit.error || essayStored?.response?.text !== "hacked") &&
      essayStored?.response?.text === "Edited essay",
    studentEdit.error?.message ?? describe(essayStored?.response),
  );

  const { data: allAudit } = await admin
    .from("assessment_admin_events")
    .select("detail")
    .eq("assessment_id", mainAssessment);
  const auditJson = JSON.stringify(allAudit ?? []);
  check(
    "audit rows contain no credentials, tokens or signed file URLs",
    !/service_role|password|access_token|signed|file_url/i.test(auditJson),
    `${(allAudit ?? []).length} audit row(s) checked`,
  );

  return results;
}

let runError = null;
try {
  await run();
} catch (error) {
  runError = error;
  console.error("\nSuite aborted:", error?.message ?? error);
} finally {
  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------
  try {
    for (const assessmentId of created.assessments) {
      await admin
        .from("assessment_admin_events")
        .delete()
        .eq("assessment_id", assessmentId);
      await admin.from("attempts").delete().eq("assessment_id", assessmentId);
      await admin.from("assessments").delete().eq("id", assessmentId);
    }
    for (const gradeId of created.grades) {
      await admin.from("grades").delete().eq("id", gradeId);
    }
    for (const userId of created.users) {
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { error } = await admin.auth.admin.deleteUser(userId);
        if (!error) {
          lastError = null;
          break;
        }
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (lastError) {
        console.error("user delete failed", userId, lastError.message);
      }
    }

    if (created.users.length > 0) {
      const { data: leftProfiles } = await admin
        .from("profiles")
        .select("id")
        .in("id", created.users);
      check(
        "cleanup removes every staging test user",
        (leftProfiles ?? []).length === 0,
        `${(leftProfiles ?? []).length} profile(s) left`,
      );
    }
    if (created.assessments.length > 0) {
      const { data: leftAssessments } = await admin
        .from("assessments")
        .select("id")
        .in("id", created.assessments);
      check(
        "cleanup removes every staging test assessment",
        (leftAssessments ?? []).length === 0,
        `${(leftAssessments ?? []).length} assessment(s) left`,
      );
    }
  } catch (cleanupError) {
    console.error("cleanup failed:", cleanupError.message);
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} checks passed, ${failed.length} failed.`,
  );

  if (failed.length > 0) {
    console.log("\nFailed checks:");
    for (const failure of failed) {
      console.log(`- ${failure.name}: ${failure.detail}`);
    }
  }

  process.exitCode = failed.length > 0 || runError ? 1 : 0;
}
