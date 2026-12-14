import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerReaderWorker } from "./register-worker";
import "./styles.css";

void registerReaderWorker();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
