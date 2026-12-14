import { Rpc } from "@opencode/plugin/rpc"

export const Stats = Rpc.define({
  id: "victor-choe-harness",
  methods: {
    summary: {
      input: {
        type: "object",
        properties: { workspaceID: { type: "string" } },
        additionalProperties: false,
      },
      output: { type: "string" },
    },
  },
  events: {},
})
