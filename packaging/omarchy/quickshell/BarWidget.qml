import QtQuick
import QtQuick.Layouts

Item {
  id: barWidget
  implicitWidth: row.implicitWidth + 16
  implicitHeight: 28

  signal clicked()

  function dotColor() {
    if (Service.statusClass === "blocker") return "#f38ba8"
    if (Service.statusClass === "attention") return "#f9e2af"
    if (Service.statusClass === "idle") return "#a6e3a1"
    return "#6c7086"
  }

  RowLayout {
    id: row
    anchors.centerIn: parent
    spacing: 6

    Rectangle {
      width: 8
      height: 8
      radius: 4
      color: barWidget.dotColor()
    }

    Text {
      text: Service.label
      color: "#cdd6f4"
      font.pixelSize: 12
      font.weight: Service.statusClass === "blocker" ? Font.DemiBold : Font.Normal
    }
  }

  MouseArea {
    anchors.fill: parent
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    hoverEnabled: true
    onClicked: mouse => {
      if (mouse.button === Qt.RightButton) {
        Service.refresh()
      } else {
        barWidget.clicked()
      }
    }
  }
}
