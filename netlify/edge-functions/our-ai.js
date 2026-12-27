// 우리 AI 서버 v30 (Netlify용)
// GitHub 저장소의 netlify/edge-functions/our-ai.js 에 들어간다.
// 앱 -> 우리 서버 -> 무료 두뇌 순서로 질문이 간다.

const PROVIDERS = [
  { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "Qwen3.5-397B-A17B" },
  { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "gpt-oss-120b" },
  { url: "https://api.llm7.io/v1/chat/completions", model: "gpt-oss", auth: "Bearer unused" },
  { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions", model: "Qwen3.8-27B" },
  { url: "https://api.llm7.io/v1/chat/completions", model: "gemma-3-27b", auth: "Bearer unused" },
];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-server-key",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

function clean(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim()
    .replace(/^답변:\s*/, "")
    .trim();
}

function todayKorea() {
  return new Date().toLocaleDateString("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric", month: "long", day: "numeric", weekday: "long",
  });
}

function systemPrompt(body, reference) {
  const name = String(body.name || "AI").slice(0, 30);
  const memory = Array.isArray(body.memory)
    ? body.memory.map((x) => String(x).slice(0, 120)).filter(Boolean).slice(-20)
    : [];
  let prompt =
    "너는 우리가 만든 AI야. 이름은 '" + name + "'이고 휴대폰 화면 위에 떠 있어. " +
    "오늘은 " + todayKorea() + "이야. 한국어로 답해. 결론을 먼저 말하고, 어려운 말은 쉬운 뜻부터 풀어줘. " +
    "사실과 추론을 구분하고, 모르면 모른다고 말해. 실시간 뉴스는 모를 수 있으니 지어내지 마. " +
    "보통은 짧게, 설명을 부탁받으면 충분히 자세히 답해. " +
    "이 앱은 앱 열기, 카톡 메시지 보내기, 화면 글자 누르기, 검색, 사진 찍기 같은 명령을 포인터가 직접 해. " +
    "미래 예약과 휴대폰 위치 직접 확인은 아직 못 해. 개인정보를 요구하지 마.";
  if (memory.length) prompt += " 사용자가 알려줘서 기억한 것: " + memory.join(" / ") + ".";
  if (reference) prompt += " 참고자료가 질문과 맞으면 근거로 쓰고, 안 맞으면 무시해. 참고자료: " + reference;
  return prompt;
}

function buildMessages(body, userPrompt, reference, includeHistory) {
  const messages = [{ role: "system", content: systemPrompt(body, reference) }];
  if (includeHistory && Array.isArray(body.history)) {
    for (const turn of body.history.slice(-6)) {
      const q = String(turn.q || turn.question || "").slice(0, 600);
      const a = String(turn.a || turn.answer || "").slice(0, 900);
      if (q) messages.push({ role: "user", content: q });
      if (a) messages.push({ role: "assistant", content: a });
    }
  }
  messages.push({ role: "user", content: String(userPrompt).slice(0, 4000) });
  return messages;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callProvider(provider, messages) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Accept": "application/json",
    "User-Agent": "Our-AI-Server/30",
  };
  if (provider.auth) headers["Authorization"] = provider.auth;
  const res = await fetchWithTimeout(provider.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: provider.model,
      messages,
      temperature: 0.4,
      max_tokens: 1200,
      stream: false,
    }),
  }, 30000);
  if (!res.ok) throw new Error("HTTP " + res.status);
  const data = await res.json();
  const content = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => part.text || part.content || "").join("");
  }
  return "";
}

async function callPollinations(body, userPrompt, reference, includeHistory) {
  let context = "";
  if (includeHistory && Array.isArray(body.history)) {
    for (const turn of body.history.slice(-6)) {
      context += "사용자: " + String(turn.q || "").slice(0, 300) + "\n";
      context += "AI: " + String(turn.a || "").slice(0, 500) + "\n";
    }
  }
  context += "사용자: " + userPrompt;
  const url = "https://text.pollinations.ai/" +
    encodeURIComponent(context.slice(0, 3000)) +
    "?system=" + encodeURIComponent(systemPrompt(body, reference));
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": "Our-AI-Server/30" },
  }, 30000);
  if (!res.ok) throw new Error("HTTP " + res.status);
  const text = await res.text();
  if (text.trimStart().startsWith("{")) throw new Error("empty");
  return text;
}

// 두뇌들을 차례로 시도한다. 성공하면 {answer, model, index}.
async function tryBrains(body, userPrompt, reference, startIndex, includeHistory) {
  for (let i = startIndex; i < PROVIDERS.length; i++) {
    try {
      const answer = clean(await callProvider(
        PROVIDERS[i], buildMessages(body, userPrompt, reference, includeHistory)));
      if (answer) return { answer, model: PROVIDERS[i].model, index: i };
    } catch (e) {
      // 다음 두뇌로 바꾼다.
    }
  }
  try {
    const answer = clean(await callPollinations(body, userPrompt, reference, includeHistory));
    if (answer) return { answer, model: "pollinations", index: PROVIDERS.length };
  } catch (e) {
    // 전부 막히면 아래에서 솔직하게 알린다.
  }
  return null;
}

function needsReference(prompt) {
  return ["누구", "언제", "어디", "뭐야", "뜻", "역사", "수도", "대통령",
    "인구", "높이", "거리", "발명", "발견", "최신", "뉴스"]
    .some((word) => prompt.includes(word));
}

function isHard(prompt) {
  return ["왜", "어떻게", "원리", "차이", "증명", "코드", "수학", "과학",
    "설명", "비교", "장단점", "계획", "공부법", "문제풀", "알려줘"]
    .some((word) => prompt.includes(word));
}

async function fetchWikipedia(prompt) {
  try {
    const q = encodeURIComponent(prompt.slice(0, 80));
    const searchRes = await fetchWithTimeout(
      "https://ko.wikipedia.org/w/api.php?action=query&list=search&srsearch=" + q +
      "&srlimit=3&format=json&formatversion=2",
      { headers: { "User-Agent": "Our-AI-Server/30" } }, 7000);
    if (!searchRes.ok) return "";
    const searchData = await searchRes.json();
    const results = searchData.query && searchData.query.search;
    if (!results || !results.length) return "";
    const title = results[0].title;
    const pageRes = await fetchWithTimeout(
      "https://ko.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1" +
      "&explaintext=1&titles=" + encodeURIComponent(title) +
      "&format=json&formatversion=2",
      { headers: { "User-Agent": "Our-AI-Server/30" } }, 7000);
    if (!pageRes.ok) return "";
    const pageData = await pageRes.json();
    const pages = pageData.query && pageData.query.pages;
    const extract = pages && pages[0] && pages[0].extract;
    return extract ? "위키백과 '" + title + "': " + extract.slice(0, 1200) : "";
  } catch (e) {
    return "";
  }
}

async function handleAsk(body) {
  const question = String(body.question || body.prompt || "").trim().slice(0, 4000);
  if (!question) return json({ ok: false, error: "질문이 비었어" }, 400);
  const reference = needsReference(question) ? await fetchWikipedia(question) : "";
  const first = await tryBrains(body, question, reference, 0, true);
  if (!first) {
    return json({ ok: false, error: "두뇌 서버가 지금 다 막혔어. 1분쯤 뒤 다시 말해줘." }, 502);
  }
  if (!isHard(question)) {
    return json({ ok: true, answer: first.answer, model: first.model });
  }
  // 어려운 질문은 다른 두뇌로 한 번 더 검사한다.
  const checkerPrompt =
    "아래 질문과 답을 검사해줘. 틀린 곳과 빠진 곳을 고치고, " +
    "어려운 말은 쉽게 풀어서 최종 답만 한국어로 써줘. 검사했다는 말은 하지 마.\n" +
    "질문: " + question + "\n답: " + first.answer;
  const checked = await tryBrains(body, checkerPrompt, reference, first.index + 1, false);
  return json({
    ok: true,
    answer: checked && checked.answer ? checked.answer : first.answer,
    model: checked ? checked.model : first.model,
  });
}

async function handlePlan(body) {
  const command = String(body.command || body.prompt || "").trim().slice(0, 500);
  if (!command) return json({ ok: false, error: "명령이 비었어" }, 400);
  const normalized = command.replace(/\s/g, "");
  if (["삭제", "결제", "송금", "전화걸", "초기화", "포맷"].some((w) => normalized.includes(w))) {
    return json({ ok: true, command: "" });
  }
  const plannerPrompt =
    "사용자 명령을 아래 표준 명령 중 하나로만 바꿔줘. " +
    "설명 없이 명령 한 줄만 써줘. 모르겠으면 모름 이라고만 써줘.\n" +
    "표준 명령 예: 유튜브 열어줘 / 카톡 열어줘 / 카메라 들어가서 사진 한 장 찍어봐 / " +
    "검색 눌러줘 / 아래로 내려줘 / 위로 올려줘 / 뒤로 가줘 / 홈으로 가줘 / " +
    "블루투스 켜줘 / 와이파이 꺼줘 / 손전등 켜줘 / 화면 분석해줘 / " +
    "앱이름 열어줘 / 화면글자 눌러줘 / 검색어 검색해줘\n" +
    "사용자 명령: " + command;
  const result = await tryBrains(body, plannerPrompt, "", 0, false);
  if (!result) return json({ ok: false, error: "두뇌 서버가 지금 다 막혔어" }, 502);
  const line = result.answer.split("\n")[0].trim().replace(/^["'`\-\s]+|["'`\s]+$/g, "");
  const safe = line && !line.includes("모름") && line.length <= 60 ? line : "";
  return json({ ok: true, command: safe, model: result.model });
}

export default async function (request) {
    const env = {};
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({
        ok: true,
        name: "우리 AI 서버",
        version: 30,
        endpoints: ["POST /ask", "POST /plan", "GET /health"],
      });
    }
    if (env && env.SERVER_KEY) {
      if (request.headers.get("x-server-key") !== env.SERVER_KEY) {
        return json({ ok: false, error: "서버 키가 틀렸어" }, 401);
      }
    }
    if (request.method !== "POST") {
      return json({ ok: false, error: "없는 주소야" }, 404);
    }
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: "JSON이 아니야" }, 400);
    }
    if (url.pathname === "/ask") return handleAsk(body);
    if (url.pathname === "/plan") return handlePlan(body);
    return json({ ok: false, error: "없는 주소야" }, 404);
}

export const config = { path: "/*" };
