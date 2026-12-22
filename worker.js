export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ওয়েব হুক সেটআপ করার রাউট (/setup)
    if (url.pathname === "/setup") {
      const webhookUrl = `${url.origin}/webhook`;
      const tgUrl = `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/setWebhook?url=${webhookUrl}`;
      const res = await fetch(tgUrl);
      const data = await res.json();
      return new Response(JSON.stringify(data, null, 2), {
        headers: { "Content-Type": "application/json" }
      });
    }

    // টেলিগ্রাম থেকে মেসেজ রিসিভ করার রাউট (/webhook)
    if (url.pathname === "/webhook" && request.method === "POST") {
      try {
        const update = await request.json();
        const message = update.message;
        if (!message) return new Response("OK");

        const chatId = message.chat.id;
        const isPrivateChat = message.chat.type === "private";
        const text = message.text || message.caption || "";

        // /start কমান্ড
        if (text === "/start") {
          await sendMessage(
            env.TELEGRAM_TOKEN,
            chatId,
            "হ্যালো! আমি তোমার <b>AI Study Helper</b> 📚\n\nতুমি আমাকে যেকোনো পড়াশোনার প্রশ্ন লিখে পাঠাতে পারো অথবা বইয়ের/অঙ্কের <b>ছবি তুলে পাঠাতে পারো</b>—আমি সহজ বাংলায় সমাধান করে দেব!"
          );
          return new Response("OK");
        }

        // টাইপিং ইন্ডিকেটর দেখানো
        await sendChatAction(env.TELEGRAM_TOKEN, chatId, "typing");

        let parts = [];

        // ছবি থাকলে তা ডাউনলোড করে Base64-এ কনভার্ট করা
        if (message.photo && message.photo.length > 0) {
          const photo = message.photo[message.photo.length - 1]; // সর্বোচ্চ কোয়ালিটি
          const fileInfoRes = await fetch(
            `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getFile?file_id=${photo.file_id}`
          );
          const fileInfo = await fileInfoRes.json();

          if (fileInfo.ok) {
            const fileUrl = `https://api.telegram.org/file/bot${env.TELEGRAM_TOKEN}/${fileInfo.result.file_path}`;
            const imgRes = await fetch(fileUrl);
            const imgBuffer = await imgRes.arrayBuffer();
            const base64Image = arrayBufferToBase64(imgBuffer);

            parts.push({
              inlineData: {
                mimeType: "image/jpeg",
                data: base64Image
              }
            });
          }
        }

        // প্রম্পট সেট করা
        const systemPrompt =
          "তুমি একজন দক্ষ ও বন্ধুভাবাপন্ন বাংলাদেশি SSC স্টাডি টিউটর। সহজ, পরিষ্কার ও নির্ভুল বাংলায় উত্তর দাও। গণিত বা বিজ্ঞানের সমস্যা হলে ধাপে ধাপে সমাধান করো। অতিরিক্ত Markdown চিহ্ন (যেমন ** বা ###) ব্যবহার করা থেকে বিরত থাকো।";

        const userQuery = text
          ? `${systemPrompt}\n\nছাত্রের প্রশ্ন: ${text}`
          : `${systemPrompt}\n\nএই ছবিটি ভালোভাবে দেখে এর সমাধান বা ব্যাখ্যা সহজ বাংলায় দাও।`;

        parts.push({ text: userQuery });

        // Gemini API কল করা
        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts }]
            })
          }
        );

        const geminiData = await geminiRes.json();

        let reply =
          "দুঃখিত, এই মুহূর্তে উত্তর তৈরি করতে সমস্যা হচ্ছে। একটু পরে আবার চেষ্টা করো।";
        if (
          geminiData.candidates &&
          geminiData.candidates[0]?.content?.parts?.[0]?.text
        ) {
          reply = geminiData.candidates[0].content.parts[0].text;
        } else if (geminiData.error) {
          reply = `API Error: ${geminiData.error.message}`;
        }

        // প্রাইভেট চ্যাটে এবং মেসেজ ছোট হলে স্ট্রিমিং ইফেক্ট ব্যবহার করা
        if (isPrivateChat && reply.length <= 3900) {
          await sendStreamingMessage(env.TELEGRAM_TOKEN, chatId, reply);
        } else {
          // বড় উত্তর বা গ্রুপ চ্যাটের ক্ষেত্রে সাধারণভাবে ভাগ করে পাঠানো
          await sendLongMessage(env.TELEGRAM_TOKEN, chatId, reply);
        }
      } catch (err) {
        console.error(err);
      }
      return new Response("OK");
    }

    return new Response("AI Study Helper Bot is running!");
  }
};

// ছোট বিরতি (delay) দেওয়ার হেল্পার ফাংশন
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// HTML এরর এড়ানোর জন্য স্পেশাল ক্যারেক্টার এস্কেপ করার ফাংশন
function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// sendMessageDraft দিয়ে লাইভ টাইপিং/স্ট্রিমিং ইফেক্ট পাঠানোর ফাংশন
async function sendStreamingMessage(token, chatId, rawText) {
  const safeText = escapeHtml(rawText);
  const lines = safeText.split("\n").filter((line) => line.trim() !== "");

  // যদি এক লাইনের উত্তর হয়, তবে সরাসরি পাঠিয়ে দেওয়া
  if (lines.length <= 1) {
    await sendMessage(token, chatId, safeText);
    return;
  }

  const draftId = Math.floor(100000000000 + Math.random() * 900000000000);
  let fullText = "";

  // লাইনের সংখ্যা খুব বেশি হলে প্রতি ধাপে কিছুটা দ্রুত দেখানোর জন্য ডিলে অ্যাডজাস্ট করা
  const delayMs = lines.length > 10 ? 300 : 500;

  for (let i = 0; i < lines.length; i++) {
    fullText += lines[i] + "\n\n";

    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessageDraft`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          draft_id: draftId,
          text: fullText.trim(),
          parse_mode: "HTML"
        })
      });
    } catch (e) {
      // ড্রাফট ফেইল করলেও মূল মেসেজ পাঠানো বন্ধ হবে না
      console.error("Draft error:", e);
    }

    if (i < lines.length - 1) {
      await sleep(delayMs);
    }
  }

  // সবশেষে স্থায়ী মেসেজ হিসেবে পাঠানো
  await sendMessage(token, chatId, fullText.trim());
}

// ছোট মেসেজ পাঠানোর ফাংশন
async function sendMessage(token, chatId, text) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      parse_mode: "HTML"
    })
  });
}

// বড় উত্তর ভাগ করে পাঠানোর ফাংশন (Telegram limit 4096 chars)
async function sendLongMessage(token, chatId, rawText) {
  const safeText = escapeHtml(rawText);
  const maxLength = 4000;
  for (let i = 0; i < safeText.length; i += maxLength) {
    const chunk = safeText.substring(i, i + maxLength);
    await sendMessage(token, chatId, chunk);
  }
}

// টাইপিং স্ট্যাটাস দেখানোর ফাংশন
async function sendChatAction(token, chatId, action) {
  await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      action: action
    })
  });
}

// ArrayBuffer থেকে Base64 কনভার্ট করার ফাংশন
function arrayBufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
