# Skills

Agent skills (Claude Code format) describing how to work on OpenLights.
To make them available to Claude Code in this repository:

	ln -s ../skills .claude/skills

| Skill | Use it to |
|---|---|
| `openlights-dev` | understand the layout, conventions and make targets (start here) |
| `add-test-section` | add tests to an existing or a new section |
| `add-provider` | add a GPS/routing provider or a new provider kind |
| `protocol-change` | change `protocols/openlights.proto` on both sides |
| `light-rhythm` | estimate a light's rhythm from events and the probability it is red |
