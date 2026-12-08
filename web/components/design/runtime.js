// Minimal stand-in for the Claude Design runtime's DCLogic, so the generated
// screens run as plain React class components.
import React from "react";

export class DCLogic extends React.Component {
  constructor(props) {
    super(props);
    this.state = {};
  }
  renderVals() {
    return {};
  }
}

// Turns an inline CSS string ("color: red; --x: 1") into a React style object.
export function css(text) {
  const out = {};
  if (!text) return out;
  for (const decl of String(text).split(";")) {
    const k = decl.indexOf(":");
    if (k < 0) continue;
    const prop = decl.slice(0, k).trim();
    const value = decl.slice(k + 1).trim();
    if (!prop) continue;
    const key = prop.startsWith("--") ? prop : prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    out[key] = value;
  }
  return out;
}
