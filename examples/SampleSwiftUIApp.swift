import SwiftUI

@main
struct SampleAutomationHubApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    @State private var text = ""
    @State private var didSave = false

    var body: some View {
        NavigationStack {
            Form {
                TextField("Message", text: $text)
                    .accessibilityIdentifier("sample.messageField")

                Button("Save") {
                    didSave = true
                }
                .accessibilityIdentifier("sample.saveButton")

                if didSave {
                    Text("Saved")
                        .accessibilityIdentifier("sample.savedState")
                } else {
                    Text("Nothing saved")
                        .accessibilityIdentifier("sample.emptyState")
                }
            }
            .accessibilityIdentifier("sample.contentForm")
            .navigationTitle("AutomationHub Sample")
        }
        .accessibilityIdentifier("sample.root")
    }
}
