pragma Singleton
import QtQuick
import Quickshell
import Quickshell.Io

Singleton {
  id: root

  property bool connected: false
  property string statusClass: "signed-out"
  property string label: "MindGraph"
  property string tooltip: "MindGraph is signed out — open Omarchy menu to connect."
  property int activeBlockers: 0
  property int pausedBlockers: 0
  property int pendingDecisions: 0
  // "cloud", "local" or "self-hosted"; the dashboard exists only on Cloud.
  property string server: "cloud"

  function refresh() {
    if (!pollProcess.running) {
      pollProcess.running = true
    }
  }

  function launchTui(subcommand) {
    Quickshell.execDetached(["omarchy-launch-tui", "mindgraph-mcp", "desktop", subcommand, "--from-menu"])
  }

  function openDashboard() {
    Quickshell.execDetached(["mindgraph-mcp", "desktop", "dashboard"])
  }

  Process {
    id: pollProcess
    command: ["mindgraph-mcp", "desktop", "bar-status", "--json"]
    running: true

    stdout: SplitParser {
      onRead: data => {
        try {
          const parsed = JSON.parse(data)
          root.connected = Boolean(parsed.connected)
          root.statusClass = parsed.class || "signed-out"
          root.label = parsed.text || "MindGraph"
          root.tooltip = parsed.tooltip || ""
          root.activeBlockers = Number(parsed.activeBlockers || 0)
          root.pausedBlockers = Number(parsed.pausedBlockers || 0)
          root.pendingDecisions = Number(parsed.pendingDecisions || 0)
          root.server = parsed.server || "cloud"
        } catch (e) {
          // Ignore partial or malformed lines; next poll will recover.
        }
      }
    }
  }

  Timer {
    interval: 15000
    running: true
    repeat: true
    onTriggered: root.refresh()
  }
}
