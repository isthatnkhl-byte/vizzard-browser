import React from "react";
import ReactDOM from "react-dom/client";
import "../styles/app.css";
import { NewTabApp } from "./NewTabApp";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <NewTabApp />
  </React.StrictMode>,
);
