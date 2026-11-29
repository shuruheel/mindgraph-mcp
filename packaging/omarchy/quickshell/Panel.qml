import QtQuick
import QtQuick.Layouts

Rectangle {
  id: panel
  width: 280
  implicitHeight: content.implicitHeight + 24
  radius: 10
  color: "#1e1e2e"
  border.color: "#313244"
  border.width: 1

  ColumnLayout {
    id: content
    anchors.fill: parent
    anchors.margins: 12
    spacing: 8

    RowLayout {
      Layout.fillWidth: true
      Text {
        text: Service.label
        color: "#cdd6f4"
        font.pixelSize: 14
        font.weight: Font.DemiBold
        Layout.fillWidth: true
      }
      Text {
        text: !Service.connected ? "Signed out"
          : Service.server === "local" ? "This computer"
          : Service.server === "self-hosted" ? "Your server"
          : "Connected"
        color: Service.connected ? "#a6e3a1" : "#6c7086"
        font.pixelSize: 11
      }
    }

    Text {
      text: Service.tooltip
      color: "#a6adc8"
      font.pixelSize: 12
      wrapMode: Text.WordWrap
      Layout.fillWidth: true
    }

    Rectangle {
      Layout.fillWidth: true
      height: 1
      color: "#313244"
    }

    Repeater {
      model: Service.connected
        ? (Service.server === "cloud" ? [{ label: "Open Dashboard", action: "dashboard" }] : []).concat([
            { label: "Resume work", action: "resume" },
            { label: "Remember this", action: "remember" },
            { label: "Recall", action: "recall" },
            { label: "Manage exclusions", action: "exclude" },
            { label: "Configure apps", action: "setup" },
            { label: "Disconnect", action: "disconnect" }
          ])
        : [
            { label: "Connect MindGraph", action: "setup" }
          ]

      delegate: Rectangle {
        required property var modelData
        Layout.fillWidth: true
        height: 30
        radius: 6
        color: area.containsMouse ? "#313244" : "transparent"

        Text {
          anchors.verticalCenter: parent.verticalCenter
          anchors.left: parent.left
          anchors.leftMargin: 8
          text: modelData.label
          color: "#cdd6f4"
          font.pixelSize: 12
        }

        MouseArea {
          id: area
          anchors.fill: parent
          hoverEnabled: true
          onClicked: {
            if (modelData.action === "dashboard") {
              Service.openDashboard()
            } else {
              Service.launchTui(modelData.action)
            }
          }
        }
      }
    }
  }
}
