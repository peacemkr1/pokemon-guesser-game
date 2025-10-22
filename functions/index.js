/* eslint-env node */
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { GoogleGenerativeAI } from "@google/generative-ai";
import fetch from "node-fetch";

// Fallback names in case PokeAPI is unavailable
const FALLBACK_POKEDEX = [
  "Bulbasaur","Ivysaur","Venusaur","Charmander","Charmeleon","Charizard",
  "Squirtle","Wartortle","Blastoise","Pikachu","Jigglypuff","Meowth",
  "Psyduck","Eevee","Snorlax","Mewtwo"
];

// In-memory cache of all Pokémon names (capitalized)
const POKEDEX_CACHE = { names: null, fetchedAt: 0 };
const ONE_YEAR = 365 * 24 * 60 * 60 * 1000;

function capitalize(s){
  s = String(s || "");
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

async function loadPokedex() {
  if (Array.isArray(POKEDEX_CACHE.names) && Date.now() - POKEDEX_CACHE.fetchedAt < ONE_YEAR) {
    return POKEDEX_CACHE.names;
  }
  try {
    const url = "https://pokeapi.co/api/v2/pokemon?limit=2000";
    const resp = await fetch(url, { headers: { "User-Agent": "pokeguesser/1.0 (+firebase)" } });
    if (!resp.ok) throw new Error(`PokeAPI error: ${resp.status}`);
    const data = await resp.json();
    // Truncate at hyphen and deduplicate base names
    const seen = new Set();
    const names = [];
    for (const r of (data.results || [])) {
      let name = r?.name;
      if (!name) continue;
      // Truncate at first hyphen, if any
      const base = name.split("-")[0];
      const baseCap = capitalize(base);
      if (!seen.has(baseCap)) {
        seen.add(baseCap);
        names.push(baseCap);
      }
    }
    if (names.length) {
      POKEDEX_CACHE.names = names;
      POKEDEX_CACHE.fetchedAt = Date.now();
      return names;
    }
    // Fallback if empty
    return FALLBACK_POKEDEX;
  } catch (e) {
    console.warn("loadPokedex failed, using fallback list:", e?.message || e);
    return FALLBACK_POKEDEX;
  }
}

async function pickRandomPokemon(excludeName){
  const list = await loadPokedex();
  let name = list[Math.floor(Math.random() * list.length)];
  // avoid immediate repeats
  for (let i = 0; i < 5 && excludeName && normalize(name) === normalize(excludeName); i++) {
    name = list[Math.floor(Math.random() * list.length)];
  }
  return name;
}

// Helper to validate a Pokémon name against the Pokédex list
async function isValidPokemonName(name) {
  const list = await loadPokedex();
  const q = String(name || "").trim().toLowerCase();
  return list.some((n) => String(n).toLowerCase() === q);
}
// HTTP function to return the cached Pokédex list
export const pokedex = onRequest({ cors: true }, async (req, res) => {
  try {
    const names = await loadPokedex();
    return res.json({ names });
  } catch (e) {
    console.error("pokedex error", e);
    return res.status(500).json({ error: "failed to load pokedex" });
  }
});

initializeApp();
const db = getFirestore();

// Define secret (Gen 2)
const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");

function normalize(s) { return String(s || "").trim().toLowerCase(); }

async function uidFromReq(req) {
  const raw = req.headers.authorization || "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7) : raw;
  if (!token) throw new Error("Missing Authorization Bearer token");
  const { uid } = await getAuth().verifyIdToken(token);
  return uid;
}

function gemini() {
  const key = GEMINI_API_KEY.value(); // <- read secret
  if (!key) {
    console.error("GEMINI_API_KEY is not set");
    throw new Error("Missing Gemini API key");
  }
  const genAI = new GoogleGenerativeAI(key);
  
  return genAI.getGenerativeModel({ model: "gemini-2.5-flash-lite" });
}

// Accept JSON or plain text so we don't fall back unnecessarily
async function generateClue(target) {
  const model = gemini();

  const system = `You are the host of a Pokémon guessing game.
Reply ONLY with JSON like {"clue":"<one or three short sentences that really describe the pokemon>"}.
Do NOT reveal the Pokémon name. Make sure to include the Pokémon dex number in the clue as Dex No. X.`;
  const user = `Describe this Pokémon so the player can guess it: ${target}.`;

  const prompt = `${system}\n\n${user}`;
  let fallback = "Here's a mysterious Pokémon. Can you guess it?";

  try {
    // IMPORTANT: pass an object with { contents: [...] }
    const resp = await model.generateContent({
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
    });

    const raw = (resp?.response?.text?.() || "").trim();
    console.log("Gemini raw length:", raw.length);

    // Try to parse JSON first
    const jsonish = raw.match(/\{[\s\S]*\}/)?.[0];
    if (jsonish) {
      const parsed = JSON.parse(jsonish);
      if (parsed?.clue?.trim()) return parsed.clue.trim();
    }
    // Otherwise accept raw text
    if (raw) return raw;
  } catch (e) {
    console.warn("generateClue: Gemini call/parse failed; using fallback.", e?.message || e);
  }
  return fallback;
}

// Attach the secret to each function
export const start = onRequest({ cors: true, secrets: [GEMINI_API_KEY] }, async (req, res) => {
  try {
    if (req.method !== "POST")
      return res.status(405).set("Allow", "POST").json({ error: "method not allowed" });

    const uid = await uidFromReq(req);

    const gameRef = db.collection("users").doc(uid).collection("games").doc();
    const target = await pickRandomPokemon();

    await gameRef.set({
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "active",
      rounds: 1,
      lives: 3, // start each session with 3 lives
    });
    await db.collection("gameSecrets").doc(gameRef.id).set({ ownerUid: uid, targetName: target });

    const clue = await generateClue(target);
    await gameRef.collection("messages").add({ role: "assistant", text: clue, createdAt: Date.now() });

    return res.json({ gameId: gameRef.id, clue });
  } catch (e) {
    console.error("start error", e);
    const code = String(e?.message || "").includes("Authorization") ? 401 : 500;
    return res.status(code).json({ error: code === 401 ? "unauthorized" : "start failed" });
  }
});

export const ask = onRequest({ cors: true, secrets: [GEMINI_API_KEY] }, async (req, res) => {
  try {
    if (req.method !== "POST")
      return res.status(405).set("Allow", "POST").json({ error: "method not allowed" });

    const uid = await uidFromReq(req);
    const { gameId } = req.body || {};
    if (!gameId) return res.status(400).json({ error: "missing gameId" });

    const secret = await db.collection("gameSecrets").doc(gameId).get();
    if (!secret.exists || secret.get("ownerUid") !== uid)
      return res.status(404).json({ error: "no game" });

    const target = secret.get("targetName");
    const clue = await generateClue(target);

    const gameRef = db.collection("users").doc(uid).collection("games").doc(gameId);
    await gameRef.collection("messages").add({ role: "assistant", text: clue, createdAt: Date.now() });
    await gameRef.set({ updatedAt: Date.now() }, { merge: true });

    return res.json({ clue });
  } catch (e) {
    console.error("ask error", e);
    const code = String(e?.message || "").includes("Authorization") ? 401 : 500;
    return res.status(code).json({ error: code === 401 ? "unauthorized" : "hint failed" });
  }
});

export const guess = onRequest({ cors: true, secrets: [GEMINI_API_KEY] }, async (req, res) => {
  try {
    if (req.method !== "POST")
      return res.status(405).set("Allow", "POST").json({ error: "method not allowed" });

    const uid = await uidFromReq(req);
    const { gameId, guess } = req.body || {};
    if (!gameId || !guess) return res.status(400).json({ error: "missing fields" });

    const secretRef = db.collection("gameSecrets").doc(gameId);
    const secret = await secretRef.get();
    if (!secret.exists || secret.get("ownerUid") !== uid)
      return res.status(404).json({ error: "no game" });

    const target = secret.get("targetName");

    const gameRef = db.collection("users").doc(uid).collection("games").doc(gameId);
    const gameSnap = await gameRef.get();
    if (!gameSnap.exists) return res.status(404).json({ error: "no game" });

    const status = gameSnap.get("status") || "active";
    const lives  = Number(gameSnap.get("lives") ?? 0);

    // Block guesses when game is not active or out of lives
    if (status !== "active" || lives <= 0) {
      await gameRef.collection("messages").add({
        role: "assistant",
        text: "Game over — you’re out of lives. Start a new game to play again.",
        createdAt: Date.now(),
      });
      return res.status(400).json({ error: "game over", lives, status });
    }

    // Validate the guess against the Pokédex so typos don't cost lives
    const validName = await isValidPokemonName(guess);
    if (!validName) {
      await gameRef.collection("messages").add({
        role: "assistant",
        text: "That doesn’t look like a valid Pokémon name. Please choose from the suggestions.",
        createdAt: Date.now(),
      });
      return res.status(400).json({ error: "invalid_name" });
    }

    // Log the user's guess
    await gameRef.collection("messages").add({
      role: "user",
      text: `My guess: ${guess}`,
      createdAt: Date.now(),
    });

    const correct = normalize(target) === normalize(guess);

    if (correct) {
      // Celebrate and continue with the next round, lives unchanged
      await gameRef.collection("messages").add({
        role: "assistant",
        text: `Correct! It was ${target} 🎉`,
        createdAt: Date.now(),
      });

      // Choose a different next target
      const nextTarget = await pickRandomPokemon(target);
      await secretRef.set({ ownerUid: uid, targetName: nextTarget });

      await gameRef.set(
        { status: "active", updatedAt: Date.now(), rounds: FieldValue.increment(1) },
        { merge: true }
      );

      const nextClue = await generateClue(nextTarget);
      await gameRef.collection("messages").add({
        role: "assistant",
        text: `New round! ${nextClue}`,
        createdAt: Date.now(),
      });

      return res.json({ correct: true, lives, status: "active", nextClue });
    } else {
      // Decrement lives for incorrect guess
      await gameRef.set(
        { updatedAt: Date.now(), lives: FieldValue.increment(-1) },
        { merge: true }
      );

      const remaining = Math.max(0, lives - 1);

      if (remaining <= 0) {
        await gameRef.set({ status: "over" }, { merge: true });
        await gameRef.collection("messages").add({
          role: "assistant",
          text: "Nope… and that was your last life. Can't catch 'em all this time!",
          createdAt: Date.now(),
        });
        return res.json({ correct: false, lives: 0, status: "over" });
      }

      await gameRef.collection("messages").add({
        role: "assistant",
        text: `Nope! Try again. Lives left: ${remaining}`,
        createdAt: Date.now(),
      });
      return res.json({ correct: false, lives: remaining, status: "active" });
    }
  } catch (e) {
    console.error("guess error", e);
    const code = String(e?.message || "").includes("Authorization") ? 401 : 500;
    return res.status(code).json({ error: code === 401 ? "unauthorized" : "guess failed" });
  }
});