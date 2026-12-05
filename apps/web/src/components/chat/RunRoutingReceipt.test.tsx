import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { RunRoutingReceipt } from "./RunRoutingReceipt";

vi.mock("gt-react", () => ({ useGT: () => (text: string) => text }));

it.each([
  ["auto", "Auto"],
  ["failover", "Switched after usage limit"],
  [undefined, ""],
] as const)("renders the receipt for routing source %s", (routedBy, label) => {
  const markup = renderToStaticMarkup(<RunRoutingReceipt routedBy={routedBy} />);
  expect(markup.replace(/<[^>]+>/g, "")).toBe(label);
});
