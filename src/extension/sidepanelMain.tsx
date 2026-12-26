import React from "react";
import ReactDOM from "react-dom/client";
import "../styles/app.css";
import { SidePanelApp } from "./SidePanelApp";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <SidePanelApp />
  </React.StrictMode>,
);
