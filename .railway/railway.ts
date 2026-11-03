import { defineRailway, github, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "off-brand-stream-tools";
export default defineRailway(() => {
  // SQLite lives here. Keep this mount or the next apply would detach the data volume.
  const data = volume("off-brand-stream-tools-volume", { region: "iad", sizeMB: 500 });
  const offBrandStreamTools = service("off-brand-stream-tools", {
    source: github("MattDank3eyes/Off-Brand-Stream-Tools"),
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    healthcheck: "/health",
    healthcheckTimeout: 60,
    replicas: { "iad": 1 },
    // Restart policy ON_FAILURE is Railway's default (stored as null), max 5 retries.
    deploy: { ipv6EgressEnabled: true, restartPolicyMaxRetries: 5 },
    volumeMounts: { "/data": data },
    domains: ["offbrand.stream", "offbrandstreamertools.stream"],
  });

  return project("off-brand-stream-tools", {
    variables: { managed: false },
    resources: [data, offBrandStreamTools],
  });
});
