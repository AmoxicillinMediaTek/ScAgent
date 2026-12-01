import icon from "../../icon-agent.webp";

export const AGENT_ICON_CLASS = "scagent-icon";
export const AGENT_ICON_IMAGE = `url("${icon}") center / contain no-repeat`;

export function installPluginIcon(): () => void {
  const style = document.createElement("style");
  style.textContent = `.icon.${AGENT_ICON_CLASS}::before {
    content: "";
    display: inline-block;
    width: 1em;
    height: 1em;
    background: ${AGENT_ICON_IMAGE};
    border-radius: 0.22em;
    vertical-align: middle;
  }`;
  document.head.append(style);
  return () => style.remove();
}
