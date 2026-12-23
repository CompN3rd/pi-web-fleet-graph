import type { PiWebPluginV5 } from "@jmfederico/pi-web/plugin-api";

const plugin = {
  apiVersion: 5,
  name: "Fleet Graph",
  activate: ({ html, svg }) => ({
    contributions: {
      applicationPanels: [
        {
          id: "overview",
          title: "Fleet Graph",
          icon: svg`
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M10.5 7.6 6.5 15.4M13.5 7.6 17.5 15.4M8 18h8"/>
              <circle cx="12" cy="5" r="3"/>
              <circle cx="5" cy="18" r="3"/>
              <circle cx="19" cy="18" r="3"/>
            </svg>
          `,
          render: ({ machine }) => html`
            <section class="viewer">
              <h2>Selected machine</h2>
              <p><strong>${machine.name}</strong> · ${machine.kind}</p>
              <code>${machine.id}</code>
            </section>
          `,
        },
      ],
    },
  }),
} satisfies PiWebPluginV5;

export default plugin;
