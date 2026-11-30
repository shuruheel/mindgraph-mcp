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
  // bar-status's state: connected, signed_out, needs_sign_in, offline or limit_reached.
  property string barState: "signed_out"
  readonly property bool needsSignIn: root.barState === "needs_sign_in"
  property string statusClass: "signed-out"
  // "cloud", "local" or "self-hosted"; the dashboard exists only on Cloud.
  property string server: "cloud"
  property string tooltip: ""
  property int selectedIndex: 0
  property bool cursorActive: false

  // Blockers and decisions waiting on the person, then lanes, each
  // { title|name, kind|state, url }. They come from the Cloud work feed.
  property var needsYou: []
  property int moreNeedsYou: 0
  property var lanes: []

  readonly property int linkCount: root.needsYou.length + root.lanes.length
  readonly property int rowCount: root.linkCount + root.actions.length

  readonly property var actions: !root.connected || root.needsSignIn
    ? ["connect"]
    : (root.server === "cloud" ? ["dashboard"] : []).concat(
        ["remember", "recall", "setup"])

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  function statusText() {
    if (!root.connected) return strings.t("status.signedOut")
    if (root.needsSignIn) return strings.t("status.needsSignIn")
    if (root.barState === "offline") return strings.t("status.offline")
    if (root.barState === "limit_reached") return strings.t("status.limitReached")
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

  // Links come from bar-status, which only passes dashboard addresses.
  function openLink(url) {
    root.close()
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) url = ""
    if (url === "") Quickshell.execDetached(["mindgraph-mcp", "desktop", "dashboard"])
    else Quickshell.execDetached(["omarchy-launch-browser", url])
  }

  function activate(index) {
    if (index < root.needsYou.length) root.openLink(root.needsYou[index].url)
    else if (index < root.linkCount) root.openLink(root.lanes[index - root.needsYou.length].url)
    else if (index < root.rowCount) root.run(root.actions[index - root.linkCount])
  }

  function hover(index) {
    root.cursorActive = true
    root.selectedIndex = index
  }

  function rows(value) {
    return Array.isArray(value) ? value.filter(function(row) { return row && typeof row === "object" }) : []
  }

  function needLabel(item) {
    return strings.t("need." + item.kind) + " · " + item.title
  }

  function laneLabel(lane) {
    if (lane.blockers > 0) return lane.name + " · " + strings.t("lane.blocked").replace("%1", lane.blockers)
    return lane.state === "suspended" ? lane.name + " · " + strings.t("lane.paused") : lane.name
  }

  // While the panel is open, --panel tells the daemon to sync at once and keep the short cadence.
  function startPoll() {
    if (poll.running) return
    poll.command = ["mindgraph-mcp", "desktop", "bar-status", "--json"].concat(root.opened ? ["--panel"] : [])
    poll.running = true
  }

  function moveCursor(dy) {
    root.selectedIndex = Math.max(0, Math.min(root.rowCount - 1, root.selectedIndex + dy))
  }

  onOpenedChanged: {
    if (root.opened) {
      root.selectedIndex = 0
      root.cursorActive = false
      root.startPoll()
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
          root.barState = typeof parsed.state === "string" ? parsed.state : (root.connected ? "connected" : "signed_out")
          root.statusClass = typeof parsed.class === "string" ? parsed.class : "signed-out"
          root.server = typeof parsed.server === "string" ? parsed.server : "cloud"
          root.tooltip = typeof parsed.tooltip === "string" ? parsed.tooltip.slice(0, 300) : ""
          root.needsYou = root.rows(parsed.needsYou)
          root.moreNeedsYou = parsed.moreNeedsYou > 0 ? parsed.moreNeedsYou : 0
          root.lanes = root.rows(parsed.lanes)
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
    onTriggered: root.startPoll()
  }

  BarIconButton {
    id: button
    anchors.fill: root
    bar: root.bar
    text: "󰧑"
    active: root.statusClass === "blocker"
    dimmed: !root.connected || root.needsSignIn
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
    contentWidth: popup.fittedContentWidth(Commons.Style.space(340))
    contentHeight: popup.fittedContentHeight(popup.loadedContentHeight)

    content: PanelKeyCatcher {
      implicitHeight: column.implicitHeight
      anchors.fill: parent
      onMoveRequested: function(dx, dy) {
        if (!root.cursorActive) { root.cursorActive = true; return }
        if (dy !== 0) root.moveCursor(dy)
      }
      onActivateRequested: {
        if (root.cursorActive) root.activate(root.selectedIndex)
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
          // The list below already says what is waiting.
          visible: root.tooltip !== "" && root.needsYou.length === 0
          width: column.width
          wrapMode: Text.WordWrap
          textFormat: Text.PlainText
          text: root.tooltip
          color: Commons.Color.popups.text
          opacity: 0.75
          font.family: Commons.Style.font.family
          font.pixelSize: Commons.Style.font.caption
        }

        PanelSeparator { width: column.width; visible: root.needsYou.length > 0 }

        PanelSectionHeader {
          visible: root.needsYou.length > 0
          foreground: Commons.Color.popups.text
          text: strings.t("section.needsYou")
        }

        Repeater {
          model: root.needsYou
          Button {
            required property var modelData
            required property int index
            width: column.width
            leftAlign: true
            text: root.needLabel(modelData)
            tooltipText: modelData.title
            foreground: Commons.Color.popups.text
            hasCursor: root.cursorActive && root.selectedIndex === index
            onClicked: root.openLink(modelData.url)
            onHovered: function(isHovered) { if (isHovered) root.hover(index) }
          }
        }

        Text {
          visible: root.moreNeedsYou > 0
          width: column.width
          textFormat: Text.PlainText
          text: strings.t("need.more").replace("%1", root.moreNeedsYou)
          color: Commons.Color.popups.text
          opacity: 0.75
          font.family: Commons.Style.font.family
          font.pixelSize: Commons.Style.font.caption
        }

        PanelSeparator { width: column.width; visible: root.lanes.length > 0 }

        PanelSectionHeader {
          visible: root.lanes.length > 0
          foreground: Commons.Color.popups.text
          text: strings.t("section.lanes")
        }

        Repeater {
          model: root.lanes
          Button {
            required property var modelData
            required property int index
            readonly property int row: root.needsYou.length + index
            width: column.width
            leftAlign: true
            text: root.laneLabel(modelData)
            foreground: Commons.Color.popups.text
            hasCursor: root.cursorActive && root.selectedIndex === row
            onClicked: root.openLink(modelData.url)
            onHovered: function(isHovered) { if (isHovered) root.hover(row) }
          }
        }

        PanelSeparator { width: column.width }

        Repeater {
          model: root.actions
          Button {
            required property string modelData
            required property int index
            readonly property int row: root.linkCount + index
            width: column.width
            leftAlign: true
            text: strings.t("action." + modelData)
            foreground: Commons.Color.popups.text
            hasCursor: root.cursorActive && root.selectedIndex === row
            onClicked: root.run(modelData)
            onHovered: function(isHovered) { if (isHovered) root.hover(row) }
          }
        }
      }
    }
  }
}
