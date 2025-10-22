// frontend/src/firebase.js — Web SDK only (runs in the browser)
import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

// Your Firebase web config (public identifiers; safe to expose in client)
const firebaseConfig = {
  apiKey: "AIzaSyA-Bg_FSsMntQRfkAm_wzBxRyf9OMJtk6o",
  authDomain: "poke-game-1dce5.firebaseapp.com",
  projectId: "poke-game-1dce5",
  storageBucket: "poke-game-1dce5.firebasestorage.app",
  messagingSenderId: "621303573889",
  appId: "1:621303573889:web:70e83395f804af92cf4c80",
  measurementId: "G-PNNXKYSF60"
};

// Initialize client SDKs
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const provider = new GoogleAuthProvider();
export const db = getFirestore(app);