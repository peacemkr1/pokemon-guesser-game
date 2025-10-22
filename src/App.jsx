import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./Styles.css";
import { auth, provider, db } from "./firebase";
import {
  signInWithPopup,
  onAuthStateChanged,
  getIdToken,
  signOut,
  setPersistence,
  browserLocalPersistence,
} from "firebase/auth";
import {
  collection,
  onSnapshot,
  orderBy,
  query,
} from "firebase/firestore";

function normalizeName(s) {
  return String(s || "").trim().toLowerCase().split("-")[0];
}

export default function App() {
  const [user, setUser] = useState(null);
  const [games, setGames] = useState([]);
  const [gameId, setGameId] = useState("");
  const [messages, setMessages] = useState([]);
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState("");
  // Pokédex + input state for autocomplete/validation
  const [pokedex, setPokedex] = useState([]);        // ["bulbasaur", "ivysaur", ...]
  const nameSet = useMemo(() => new Set(pokedex.map((n) => normalizeName(n))), [pokedex]);
  const [guessValue, setGuessValue] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  // ---------- LOAD POKEDEX ONCE (AFTER SIGN-IN) ----------
  useEffect(() => {
    if (!user) return;
    (async () => {
      try {
        const res = await fetch("/api/pokedex");
        if (!res.ok) throw new Error("pokedex fetch failed: " + res.status);
        const j = await res.json();
        const names = Array.isArray(j?.names) ? j.names : [];
        // store as lowercase for consistency
        setPokedex(names.map((n) => String(n).trim()));
      } catch (e) {
        console.error("pokedex load error", e);
      }
    })();
  }, [user]);
  const onTypeGuess = useCallback((val) => {
    setGuessValue(val);
    const q = normalizeName(val);
    if (!q) { setSuggestions([]); return; }

    // Ignore names that contain hyphens (forms like pikachu-phd, landorus-therian)
    const clean = pokedex.filter((n) => !String(n).includes("-"));

    // Prefer startsWith matches, then includes; cap to 8 suggestions
    const starts = [];
    const contains = [];
    for (const name of clean) {
      const norm = normalizeName(name);
      if (norm.startsWith(q)) {
        starts.push(name);
      } else if (norm.includes(q)) {
        contains.push(name);
      }
      if (starts.length >= 8) break;
    }
    const list = [...starts, ...contains].slice(0, 8);
    setSuggestions(list);
  }, [pokedex]);
  const listRef = useRef(null);

  // ---------- DERIVED GAME STATE ----------
  const currentGame = useMemo(
    () => games.find((g) => g.id === gameId) || null,
    [games, gameId]
  );
  const gameOver =
    !!currentGame &&
    (currentGame.status !== "active" ||
      (typeof currentGame.lives === "number" && currentGame.lives <= 0));

  // ---------- AUTH STATE ----------
  useEffect(() => {
    // Persist login across reloads
    setPersistence(auth, browserLocalPersistence).catch(() => {});
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u || null);
      if (!u) {
        setGameId("");
        setMessages([]);
      }
    });
    return unsub;
  }, []);

  // ---------- LOAD GAMES (sorted by updatedAt desc) ----------
  useEffect(() => {
    if (!user) return;
    const gamesCol = collection(db, `users/${user.uid}/games`);
    const qGames = query(gamesCol, orderBy("updatedAt", "desc"));

    const unsub = onSnapshot(
      qGames,
      (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        setGames(rows);
      },
      (e) => {
        console.error("games listener error:", e?.code, e?.message);
        setErr("Failed to load sessions.");
      }
    );
    return unsub;
  }, [user]);

  // ---------- AUTO-SELECT NEWEST GAME ----------
  useEffect(() => {
    if (!gameId && games.length) {
      setGameId(games[0].id);
    }
  }, [games, gameId]);

  // ---------- LOAD MESSAGES FOR SELECTED GAME (with detailed errors + fallback) ----------
  useEffect(() => {
    if (!user || !gameId) return;

    const msgsPath = `users/${user.uid}/games/${gameId}/messages`;
    const msgsCol = collection(db, msgsPath);
    const qMsgs = query(msgsCol, orderBy("createdAt", "asc"));

    const unsub = onSnapshot(
      qMsgs,
      (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        console.log("messages snapshot:", rows);
        setMessages(rows);
        setErr("");
      },
      async (e) => {
        // Surface the real error and still try a one-time fetch
        console.error("messages listener error:", e?.code, e?.message);
        setErr(`Realtime error: ${e?.code || "unknown"} — ${e?.message || ""}`);

        try {
          const { getDocs } = await import("firebase/firestore");
          const once = await getDocs(qMsgs);
          const rows = once.docs.map((d) => ({ id: d.id, ...d.data() }));
          console.log("messages (fallback getDocs):", rows);
          setMessages(rows);
        } catch (e2) {
          console.error("messages fallback read failed:", e2?.code, e2?.message);
          setErr(`Read failed: ${e2?.code || "unknown"} — ${e2?.message || ""}`);
        }
      }
    );

    return unsub;
  }, [user, gameId]); // do NOT include `db` here – it's static

  // ---------- SCROLL CHAT TO BOTTOM ----------
  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages]);

  // ---------- HANDLERS ----------
  const login = useCallback(async () => {
    setErr("");
    try {
      await signInWithPopup(auth, provider);
    } catch (e) {
      console.error(e);
      setErr(e?.message || "Sign-in failed.");
    }
  }, []);

  const logout = useCallback(async () => {
    setErr("");
    try {
      await signOut(auth);
    } catch (e) {
      console.error(e);
      setErr("Sign-out failed.");
    }
  }, []);

  const callAPI = useCallback(async (path, body) => {
    setErr("");
    const u = auth.currentUser;
    if (!u) throw new Error("Not signed in");
    const token = await getIdToken(u, true);

    const res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body || {}),
    });

    if (!res.ok) {
      let msg = `Request failed: ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        /* ignore json parse errors */
      }
      throw new Error(msg);
    }
    return res.json();
  }, []);

  const startGame = useCallback(async () => {
    if (pending) return;
    try {
      setPending(true);
      if (!auth.currentUser) await signInWithPopup(auth, provider);
      const r = await callAPI("/api/start", {});
      if (r?.gameId) setGameId(r.gameId);
    } catch (e) {
      console.error(e);
      setErr(e?.message || "Failed to start game.");
      alert(e?.message || "Failed to start game");
    } finally {
      setPending(false);
    }
  }, [pending, callAPI]);

  const sendGuess = useCallback(async () => {
    if (pending || !gameId) return;
    const val = guessValue.trim();
    if (!val) return;
    try {
      setPending(true);
      await callAPI("/api/guess", { gameId, guess: val });
      setGuessValue("");
      setSuggestions([]);
    } catch (e) {
      console.error(e);
      setErr(e?.message || "Failed to submit guess.");
      alert(e?.message || "Failed to submit guess");
    } finally {
      setPending(false);
    }
  }, [pending, gameId, callAPI, guessValue]);

  // ---------- DERIVED ----------
  const messageCount = useMemo(() => messages.length, [messages]);

  // ---------- RENDER ----------
  if (!user) {
    return (
      <div className="app">
        <div className="main" style={{ padding: 24 }}>
          <h2>PokéGuesser</h2>
          <p>Sign in to start playing.</p>
          {err && <div className="meta" style={{ color: "#ef4444" }}>{err}</div>}
          <button type="button" onClick={login}>Sign in with Google</button>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">PokéGuesser</div>
        <div className="spacer" />
        <div className="user-cta">
          <span className="meta">Signed in as <b>{user.email}</b></span>
          <button type="button" className="secondary" onClick={logout}>Sign out</button>
        </div>
      </header>
      <div className="shell">
        {/* -------- SIDEBAR -------- */}
        <aside className="sidebar">
          <div className="header">
            <span className="meta">Your Sessions</span>
          </div>

          <button type="button" onClick={startGame} disabled={pending}>
            {pending ? "Starting…" : "Start New Game"}
          </button>

          <ul className="session-list">
            {games.map((g, index) => (
              <li
                key={g.id}
                onClick={() => setGameId(g.id)}
                className={`session ${gameId === g.id ? "active" : ""}`}
              >
                <div><b>{g.title || `Game ${games.length - index}`}</b></div>
                <small className="meta">
                  {g.status || "active"}
                  {typeof g.lives === "number" ? ` • Lives: ${g.lives}` : ""}
                  {g.rounds ? ` • Rounds: ${g.rounds}` : ""}
                </small>
              </li>
            ))}
            {!games.length && (
              <li className="session" style={{ opacity: 0.75 }}>
                <div><b>No sessions yet</b></div>
                <small className="meta">Click “Start New Game”.</small>
              </li>
            )}
          </ul>
        </aside>

        {/* -------- MAIN -------- */}
        <main className="main">
          <div className="header">
            {!!messageCount && <div className="meta">{messageCount} messages</div>}
            {currentGame && (
              <div className="meta">
                Lives: {typeof currentGame.lives === "number" ? currentGame.lives : 3}
                {currentGame.status && currentGame.status !== "active" ? ` • ${currentGame.status}` : ""}
              </div>
            )}
          </div>

          {err && (
            <div className="meta" style={{ color: "#ef4444", marginBottom: 8 }}>
              {err}
            </div>
          )}

          {!gameId ? (
            <p className="meta">Select a session or start a new game.</p>
          ) : (
            <>
              <div
                className="chat"
                ref={listRef}
                style={{ background: "#10131a" }}
              >
                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={`msg ${m.role === "user" ? "user" : "ai"}`}
                  >
                    <div className="bubble" style={{ color: "#e8ecf1" }}>
                      <b>{m.role === "user" ? "You" : "AI"}:</b>{" "}
                      {String(m.text || "")}
                    </div>
                  </div>
                ))}
                {!messages.length && (
                  <div className="meta">Loading messages…</div>
                )}
              </div>

              <div className="footer" style={{ position: "relative" }}>
                <input
                  className="input"
                  value={guessValue}
                  onChange={(e) => onTypeGuess(e.target.value)}
                  placeholder={gameOver ? "Game over — start a new game" : "Your guess…"}
                  onKeyDown={(e) => {
                    if (gameOver) return;
                    if (e.key === "Enter" && nameSet.has(normalizeName(guessValue))) {
                      e.preventDefault();
                      sendGuess();
                    }
                  }}
                  aria-label="Type your Pokémon guess"
                  style={{ color: "#e8ecf1" }}
                  disabled={gameOver}
                />
                <button
                  type="button"
                  onClick={sendGuess}
                  disabled={!gameId || pending || gameOver || !nameSet.has(normalizeName(guessValue))}
                  title={!nameSet.has(normalizeName(guessValue)) ? "Pick a valid Pokémon from suggestions" : "Submit guess"}
                >
                  Guess
                </button>

                {/* Suggestions dropdown */}
                {suggestions.length > 0 && !gameOver && (
                  <ul
                    className="suggestions"
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: "48px",
                      background: "#0f1115",
                      border: "1px solid #232838",
                      borderRadius: 12,
                      padding: 6,
                      margin: 0,
                      listStyle: "none",
                      maxHeight: "220px",
                      overflowY: "auto",
                      boxShadow: "0 8px 24px rgba(0,0,0,.35)",
                    }}
                  >
                    {suggestions.map((name) => (
                      <li key={name} style={{ margin: 0 }}>
                        <button
                          type="button"
                          className="secondary"
                          style={{
                            width: "100%",
                            textAlign: "left",
                            margin: "4px 0",
                            padding: "8px 10px",
                          }}
                          onClick={() => {
                            setGuessValue(name);
                            setSuggestions([]);
                          }}
                        >
                          {name}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}