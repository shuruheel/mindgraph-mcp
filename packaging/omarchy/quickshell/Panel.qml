pragma ComponentBehavior: Bound
import QtQuick
import Quickshell
import Quickshell.Io
import qs.Ui
import qs.Commons as Commons

// MindGraph bar widget. It polls `mindgraph-mcp desktop bar-status --json`,
// which reads the local shell daemon and makes no network calls of its own.
Panel {
  id: root
  moduleName: "mindgraph.status"
  ipcTarget: moduleName

  property bool connected: false
  property string statusClass: "signed-out"
  // "cloud", "local" or "self-hosted"; the dashboard exists only on Cloud.
  property string server: "cloud"
  property string tooltip: ""
  property int selectedIndex: 0
  property bool cursorActive: false

  readonly property var actions: !root.connected
    ? ["connect"]
    : (root.server === "cloud" ? ["dashboard"] : []).concat(
        ["resume", "remember", "recall", "exclude", "setup", "disconnect"])

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  function statusText() {
    if (!root.connected) return strings.t("status.signedOut")
    if (root.server === "local") return strings.t("status.local")
    if (root.server === "self-hosted") return strings.t("status.selfHosted")
    return strings.t("status.connected")
  }

  function run(action) {
    root.close()
    if (action === "dashboard") {
      Quickshell.execDetached(["mindgraph-mcp", "desktop", "dashboard"])
      return
    }
    var command = action === "connect" ? "setup" : action
    Quickshell.execDetached(["omarchy-launch-tui", "mindgraph-mcp", "desktop", command, "--from-menu"])
  }

  function moveCursor(dy) {
    root.selectedIndex = Math.max(0, Math.min(root.actions.length - 1, root.selectedIndex + dy))
  }

  onOpenedChanged: {
    if (root.opened) {
      root.selectedIndex = 0
      root.cursorActive = false
      if (!poll.running) poll.running = true
    }
  }

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  Process {
    id: poll
    command: ["mindgraph-mcp", "desktop", "bar-status", "--json"]
    running: true
    stdout: SplitParser {
      onRead: function(line) {
        try {
          var parsed = JSON.parse(line)
          root.connected = parsed.connected === true
          root.statusClass = typeof parsed.class === "string" ? parsed.class : "signed-out"
          root.server = typeof parsed.server === "string" ? parsed.server : "cloud"
          root.tooltip = typeof parsed.tooltip === "string" ? parsed.tooltip.slice(0, 300) : ""
        } catch (e) {
          // Ignore a partial or malformed line; the next poll recovers.
        }
      }
    }
  }

  Timer {
    interval: 15000
    running: true
    repeat: true
    onTriggered: if (!poll.running) poll.running = true
  }

  BarIconButton {
    id: button
    anchors.fill: root
    bar: root.bar
    text: "󰧑"
    active: root.statusClass === "blocker"
    dimmed: !root.connected
    tooltipText: root.tooltip || strings.t("title")
    onPressed: root.toggle()
  }

  KeyboardPanel {
    id: popup
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: popup.loadedContent
    contentWidth: popup.fittedContentWidth(Commons.Style.space(280))
    contentHeight: popup.fittedContentHeight(popup.loadedContentHeight)

    content: PanelKeyCatcher {
      implicitHeight: column.implicitHeight
      anchors.fill: parent
      onMoveRequested: function(dx, dy) {
        if (!root.cursorActive) { root.cursorActive = true; return }
        if (dy !== 0) root.moveCursor(dy)
      }
      onActivateRequested: {
        if (root.cursorActive && root.selectedIndex < root.actions.length) root.run(root.actions[root.selectedIndex])
      }
      onCloseRequested: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }

      Column {
        id: column
        width: parent.width
        spacing: Commons.Style.space(6)

        Text {
          width: column.width
          textFormat: Text.PlainText
          text: strings.t("title") + " · " + root.statusText()
          color: Commons.Color.popups.text
          font.family: Commons.Style.font.family
          font.pixelSize: Commons.Style.font.body
          font.weight: Font.DemiBold
        }

        Text {
          visible: root.tooltip !== ""
          width: column.width
          wrapMode: Text.WordWrap
          textFormat: Text.PlainText
          text: root.tooltip
          color: Commons.Color.popups.text
          opacity: 0.75
          font.family: Commons.Style.font.family
          font.pixelSize: Commons.Style.font.caption
        }

        PanelSeparator { width: column.width }

        Repeater {
          model: root.actions
          Button {
            required property string modelData
            required property int index
            width: column.width
            leftAlign: true
            text: strings.t("action." + modelData)
            foreground: Commons.Color.popups.text
            hasCursor: root.cursorActive && root.selectedIndex === index
            onClicked: root.run(modelData)
            onHovered: function(isHovered) {
              if (isHovered) {
                root.cursorActive = true
                root.selectedIndex = index
              }
            }
          }
        }
      }
    }
  }
}
