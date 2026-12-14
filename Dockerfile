FROM node:20-alpine

WORKDIR /app

COPY package.json /app/package.json
RUN npm install --omit=dev

COPY reactor-edge-agent.mjs /app/reactor-edge-agent.mjs
COPY runtime-control-plane-http.mjs /app/runtime-control-plane-http.mjs
COPY runtime-desk-http.mjs /app/runtime-desk-http.mjs
COPY runtime-desk-shelves.mjs /app/runtime-desk-shelves.mjs
COPY runtime-desk-dali.mjs /app/runtime-desk-dali.mjs
COPY runtime-desk-dali-rpc.mjs /app/runtime-desk-dali-rpc.mjs
COPY runtime-desk-dali-probe.mjs /app/runtime-desk-dali-probe.mjs
COPY runtime-desk-ecler.mjs /app/runtime-desk-ecler.mjs
COPY runtime-desk-ecler-rpc.mjs /app/runtime-desk-ecler-rpc.mjs
COPY runtime-desk-ecler-setup.mjs /app/runtime-desk-ecler-setup.mjs
COPY runtime-desk-pour-audio.mjs /app/runtime-desk-pour-audio.mjs
COPY runtime-desk-marking.mjs /app/runtime-desk-marking.mjs
COPY runtime-desk-groups.mjs /app/runtime-desk-groups.mjs
COPY runtime-desk-solutions.mjs /app/runtime-desk-solutions.mjs
COPY runtime-desk-rules-marks.mjs /app/runtime-desk-rules-marks.mjs
COPY runtime-desk-releases.mjs /app/runtime-desk-releases.mjs
COPY runtime-desk-pour.mjs /app/runtime-desk-pour.mjs
COPY runtime-desk-pour-core.mjs /app/runtime-desk-pour-core.mjs
COPY runtime-desk-ha-lights.mjs /app/runtime-desk-ha-lights.mjs
COPY runtime-desk-ha-raw.mjs /app/runtime-desk-ha-raw.mjs
COPY runtime-desk-serial-devices.mjs /app/runtime-desk-serial-devices.mjs
COPY runtime-desk-ha-bridge.mjs /app/runtime-desk-ha-bridge.mjs
COPY runtime-desk-ha-dashboard.mjs /app/runtime-desk-ha-dashboard.mjs
COPY runtime-desk-mark-sheet.mjs /app/runtime-desk-mark-sheet.mjs
COPY runtime-desk-links-sheet.mjs /app/runtime-desk-links-sheet.mjs
COPY desk-ha-dashboard-recipe.json /app/desk-ha-dashboard-recipe.json
COPY desk-ha-dashboard-curtains.yaml /app/desk-ha-dashboard-curtains.yaml
COPY runtime-desk-pour-user.mjs /app/runtime-desk-pour-user.mjs
COPY runtime-desk-pour-climate.mjs /app/runtime-desk-pour-climate.mjs
COPY runtime-desk-pour-climate-loop.mjs /app/runtime-desk-pour-climate-loop.mjs
COPY runtime-desk-pour-virt-mqtt.mjs /app/runtime-desk-pour-virt-mqtt.mjs
COPY runtime-desk-pour-occupancy.mjs /app/runtime-desk-pour-occupancy.mjs
COPY runtime-desk-pour-scene-loop.mjs /app/runtime-desk-pour-scene-loop.mjs
COPY runtime-desk-pour-cron-loop.mjs /app/runtime-desk-pour-cron-loop.mjs
COPY runtime-desk-pour-audio-loop.mjs /app/runtime-desk-pour-audio-loop.mjs
COPY runtime-desk-pour-master.mjs /app/runtime-desk-pour-master.mjs
COPY runtime-desk-pour-thermostat.mjs /app/runtime-desk-pour-thermostat.mjs
COPY runtime-desk-pour-light.mjs /app/runtime-desk-pour-light.mjs
COPY runtime-desk-pour-scenes.mjs /app/runtime-desk-pour-scenes.mjs
COPY runtime-desk-pour-cron.mjs /app/runtime-desk-pour-cron.mjs
COPY runtime-desk-pour-astro.mjs /app/runtime-desk-pour-astro.mjs
COPY runtime-desk-pour-curtain.mjs /app/runtime-desk-pour-curtain.mjs
COPY runtime-desk-pour-lint.mjs /app/runtime-desk-pour-lint.mjs
COPY runtime-desk-pour-dali-hold.mjs /app/runtime-desk-pour-dali-hold.mjs
COPY runtime-desk-pour-flrt.mjs /app/runtime-desk-pour-flrt.mjs
COPY runtime-desk-mqtt-hot.mjs /app/runtime-desk-mqtt-hot.mjs
COPY runtime-desk-pour-led-hold.mjs /app/runtime-desk-pour-led-hold.mjs
COPY runtime-desk-actuate.mjs /app/runtime-desk-actuate.mjs
COPY runtime-desk-key-scan.mjs /app/runtime-desk-key-scan.mjs
COPY runtime-desk-walk.mjs /app/runtime-desk-walk.mjs
COPY runtime-desk-passport.mjs /app/runtime-desk-passport.mjs
COPY runtime-desk-line-beacon.mjs /app/runtime-desk-line-beacon.mjs
COPY runtime-desk-audit.mjs /app/runtime-desk-audit.mjs
COPY runtime-desk-health.mjs /app/runtime-desk-health.mjs
COPY runtime-desk-gate.mjs /app/runtime-desk-gate.mjs
COPY runtime-desk-pour-vav.mjs /app/runtime-desk-pour-vav.mjs
COPY runtime-desk-field-cert.mjs /app/runtime-desk-field-cert.mjs
COPY runtime-desk-pour-stale.mjs /app/runtime-desk-pour-stale.mjs
COPY runtime-desk-pour-mqtt.mjs /app/runtime-desk-pour-mqtt.mjs
COPY desk.html /app/desk.html
COPY desk.css /app/desk.css
COPY desk.js /app/desk.js
COPY runtime-rules-inventory.mjs /app/runtime-rules-inventory.mjs
COPY wb-rules-journal-incidents.mjs /app/wb-rules-journal-incidents.mjs
COPY lib/ /app/lib/
COPY agent-bundle-files.txt /app/agent-bundle-files.txt
COPY entrypoint.sh /app/entrypoint.sh

RUN chmod +x /app/entrypoint.sh

ENTRYPOINT ["/app/entrypoint.sh"]
