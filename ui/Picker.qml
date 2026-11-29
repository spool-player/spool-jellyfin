// SPDX-License-Identifier: MPL-2.0
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Spool

FocusScope {
    id: root
    property var provider
    readonly property string kind: provider && provider.arguments ? String(provider.arguments.kind || "") : ""
    readonly property var screen: picker.item
    function routeKey(key, phase, repeat) {
        return !!(screen && screen.routeKey && screen.routeKey(key, phase, repeat))
    }
    function activate() {
        if (screen && screen.activate)
            screen.activate()
    }
    Loader {
        id: picker
        anchors.fill: parent
        focus: true
        sourceComponent: root.kind === "downloadVariant" ? variants : actions
    }
    Component {
        id: actions
        ProviderActionPicker {
            provider: root.provider
            remoteControls: Component {
                ProviderRemoteControls {
                    provider: root.provider
                    textCommand: "SendString"
                    messageCommand: "DisplayMessage"
                }
            }
        }
    }
    Component {
        id: variants
        ColumnLayout {
            spacing: Metrics.scaled(12)
            readonly property MenuRow selectedEdition: list.currentItem as MenuRow
            Component.onCompleted: Qt.callLater(() => InputKeys.focus(list.count > 0 ? list : cancel))
            function activate() {
                if (list.activeFocus && selectedEdition)
                    selectedEdition.activated()
                else if (cancel.activeFocus)
                    cancel.clicked()
            }
            function routeKey(key, phase, repeat) {
                if (key !== Qt.Key_Up && key !== Qt.Key_Down)
                    return false
                if (phase === "press") {
                    if (list.activeFocus) {
                        if (key === Qt.Key_Down && list.currentIndex === list.count - 1)
                            InputKeys.focus(cancel)
                        else if (key === Qt.Key_Down)
                            list.incrementCurrentIndex()
                        else
                            list.decrementCurrentIndex()
                    } else if (cancel.activeFocus && key === Qt.Key_Up && list.count > 0) {
                        InputKeys.focus(list)
                    }
                }
                return true
            }
            AppText {
                Layout.fillWidth: true
                text: "Choose edition to download"
                font.pixelSize: Metrics.titleSizePx
                font.weight: Font.DemiBold
                wrapMode: Text.WordWrap
            }
            ListView {
                id: list
                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true
                model: root.provider && root.provider.arguments ? root.provider.arguments.variants : []
                keyNavigationEnabled: true
                delegate: MenuRow {
                    required property var modelData
                    required property int index
                    width: ListView.view.width
                    label: modelData.label
                    detail: modelData.detail || "Unknown format"
                    highlighted: ListView.isCurrentItem && list.activeFocus
                    onHovered: list.currentIndex = index
                    onActivated: root.provider.complete({
                                                            variantId: modelData.id
                                                        })
                }
            }
            ActionButton {
                id: cancel
                Layout.alignment: Qt.AlignRight
                text: "Cancel"
                kind: "flat"
                onClicked: root.provider.close()
            }
        }
    }
}
