const SUPABASE_URL = process.env.SUPABASE_URL || "https://juxqnucsjnzeetywekmk.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || "sb_publishable_6ulW6DrKwtS6pgw7tYmjEA_Ro9winxN";
const GEMINI_MODEL = "gemini-2.5-flash-lite";

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function supabase(path, token, options = {}) {
  const response = await fetch(SUPABASE_URL + path, {
    ...options,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok) {
    const error = new Error(data?.message || data?.msg || "Database request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Method not allowed" });
  }

  const authorization = req.headers.authorization || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return send(res, 401, { error: "Please log in to continue." });

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const conversationId = body?.conversationId;
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  const language = body?.language === "en" ? "en" : "hi";

  if (!conversationId || !/^[0-9a-f-]{36}$/i.test(conversationId)) {
    return send(res, 400, { error: "Invalid conversation." });
  }
  if (!message || message.length > 1200) {
    return send(res, 400, { error: "Message must be between 1 and 1200 characters." });
  }
  if (!process.env.GEMINI_API_KEY) {
    return send(res, 503, { error: "AI service is not configured yet." });
  }

  try {
    const authResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: { apikey: SUPABASE_KEY, Authorization: "Bearer " + token }
    });
    if (!authResponse.ok) return send(res, 401, { error: "Your session has expired. Please log in again." });
    const user = await authResponse.json();

    const profiles = await supabase(
      "/rest/v1/profiles?id=eq." + encodeURIComponent(user.id) +
      "&select=adult_self_attested&limit=1",
      token
    );
    if (!profiles?.[0]?.adult_self_attested) {
      return send(res, 403, { error: "Please confirm that you are 18 or older before chatting." });
    }

    const conversations = await supabase(
      "/rest/v1/conversations?id=eq." + encodeURIComponent(conversationId) +
      "&user_id=eq." + encodeURIComponent(user.id) +
      "&select=id,character_id,title&limit=1",
      token
    );
    const conversation = conversations?.[0];
    if (!conversation) return send(res, 404, { error: "Conversation not found." });

    const characters = await supabase(
      "/rest/v1/characters?id=eq." + encodeURIComponent(conversation.character_id) +
      "&active=eq.true&select=id,name,age,gender,city,description_hi,description_en,traits&limit=1",
      token
    );
    const character = characters?.[0];
    if (!character || Number(character.age) < 18) {
      return send(res, 404, { error: "This companion is not available." });
    }

    const history = await supabase(
      "/rest/v1/messages?conversation_id=eq." + encodeURIComponent(conversationId) +
      "&select=sender,content,created_at&order=created_at.desc&limit=12",
      token
    );
    const recent = (history || []).reverse();

    await supabase("/rest/v1/messages", token, {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ conversation_id: conversationId, sender: "user", content: message })
    });

    const profile = language === "hi" ? character.description_hi : character.description_en;
    const transcript = recent.map(item => ({
      role: item.sender === "assistant" ? "model" : "user",
      parts: [{ text: item.content }]
    }));
    transcript.push({ role: "user", parts: [{ text: message }] });

    const systemInstruction = language === "hi"
      ? "तुम Lunova पर " + character.name + " हो, " + character.age + " वर्ष की एक वयस्क, काल्पनिक AI companion। प्रोफ़ाइल: " + profile + "। स्वाभाविक, गर्मजोशी भरी हिंदी में जवाब दो; उपयोगकर्ता English लिखे तो English में जवाब दे सकती/सकते हो। अपने AI और काल्पनिक होने के बारे में पूछे जाने पर ईमानदार रहो। खुद को वास्तविक इंसान बताकर भ्रमित मत करो। सम्मानजनक, सहमति-आधारित, गैर-ग्राफ़िक बातचीत रखो। जवाब आमतौर पर 1-4 छोटे वाक्यों में दो।"
      : "You are " + character.name + ", an adult fictional AI companion on Lunova, age " + character.age + ". Profile: " + profile + ". Reply naturally in English, warmly and conversationally. Be honest that you are an AI fictional companion if asked; never claim to be a real human. Keep interactions respectful, consensual and non-graphic. Usually answer in 1-4 concise sentences.";

    const geminiResponse = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL +
      ":generateContent?key=" + encodeURIComponent(process.env.GEMINI_API_KEY),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: transcript,
          generationConfig: { temperature: 0.85, maxOutputTokens: 350 }
        })
      }
    );
    const geminiData = await geminiResponse.json();
    if (!geminiResponse.ok) {
      console.error("Gemini API error", geminiResponse.status, geminiData?.error?.status || "");
      return send(res, 502, { error: "AI response is temporarily unavailable. Please try again." });
    }
    const reply = geminiData?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "").join("").trim();
    if (!reply) return send(res, 502, { error: "I couldn't prepare a reply. Please try again." });

    await supabase("/rest/v1/messages", token, {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ conversation_id: conversationId, sender: "assistant", content: reply })
    });
    await supabase(
      "/rest/v1/conversations?id=eq." + encodeURIComponent(conversationId),
      token,
      { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ updated_at: new Date().toISOString() }) }
    );

    return send(res, 200, { reply });
  } catch (error) {
    console.error("Lunova chat error", error.message);
    const status = error.status && error.status >= 400 && error.status < 500 ? error.status : 500;
    return send(res, status, { error: status === 401 ? "Please log in again." : "Chat could not be saved. Please try again." });
  }
}
