{ lib, runCommand, ... }:

# Collect every agent-facing SKILL.md into one directory shaped like
# ~/.agents/skills, so consumers can install the skills as one package.
let
  tools = [
    { name = "bdw"; skill = ../../tools/bdw/SKILL.md; }
    { name = "safe-op"; skill = ../../tools/safe-op/SKILL.md; }
    { name = "op-gws"; skill = ../../tools/op-gws/SKILL.md; }
    { name = "op-gws-onboard"; skill = ../../tools/op-gws-onboard/SKILL.md; }
    { name = "patch-gws-skills"; skill = ../../tools/patch-gws-skills/SKILL.md; }
    { name = "ibkr-local"; skill = ../../tools/ibkr-local/SKILL.md; }
    { name = "ibkr-x11"; skill = ../../tools/ibkr-x11/SKILL.md; }
    # Skill-only: how to use the gateway's tools, kept beside the Worker that implements them.
    { name = "freeagent"; skill = ../../tools/mcp-workers/gateway/skills/freeagent/SKILL.md; }
    { name = "gateway-files"; skill = ../../tools/mcp-workers/gateway/skills/gateway-files/SKILL.md; }
  ];
in
runCommand "toolbox-skills" { } ''
  mkdir -p "$out"
  ${lib.concatMapStringsSep "\n" (tool: ''
    mkdir -p "$out/${tool.name}"
    cp ${tool.skill} "$out/${tool.name}/SKILL.md"
  '') tools}
''
