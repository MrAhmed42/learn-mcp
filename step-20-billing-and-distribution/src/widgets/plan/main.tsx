import { createRoot } from "react-dom/client";
import { PlanApp } from "./PlanApp";

const root = document.getElementById("root");
if (root) createRoot(root).render(<PlanApp />);
