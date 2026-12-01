import { AGENT_ICON_IMAGE } from "../platform/pluginIcon";

export function AgentIcon({ size = 18 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block",
        flex: "none",
        width: size,
        height: size,
        background: AGENT_ICON_IMAGE,
        borderRadius: size * 0.22,
      }}
    />
  );
}
