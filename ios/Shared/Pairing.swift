import Foundation
import CryptoKit

struct PairLink: Sendable {
    let origin: URL
    let pin: String?
    let code: String

    init(_ raw: String) throws {
        let invalid = ReproError("Use the full Repro pairing link from your workspace.")
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf8.count <= 4096,
              let parts = URLComponents(string: text, encodingInvalidCharacters: false),
              parts.scheme == "repro", parts.host == "pair", parts.percentEncodedHost == "pair",
              parts.user == nil, parts.password == nil, parts.port == nil,
              parts.path.isEmpty, parts.fragment == nil, let items = parts.queryItems else { throw invalid }
        var values: [String: String] = [:]
        for item in items {
            guard ["v", "origin", "code", "pin"].contains(item.name), values[item.name] == nil,
                  let value = item.value else { throw invalid }
            values[item.name] = value
        }
        guard values["v"] == "1", let originText = values["origin"],
              let url = Self.validOrigin(originText), let code = values["code"],
              Self.validToken(code, prefix: "pc_") else { throw invalid }
        if let pin = values["pin"] {
            guard pin.utf8.count == 64, pin.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
                throw invalid
            }
        }
        origin = url
        pin = values["pin"]
        self.code = code
    }

    // Require an origin, not an arbitrary URL. Reconstruct it to reject empty
    // ports, escaped hosts, trailing slashes and ambiguous authority syntax.
    static func validOrigin(_ raw: String) -> URL? {
        guard raw.utf8.count < 512, raw.utf8.allSatisfy({ (33...126).contains($0) }),
              !raw.contains("%"), !raw.contains("\\"),
              let parts = URLComponents(string: raw, encodingInvalidCharacters: false),
              parts.scheme == "https", parts.user == nil, parts.password == nil,
              let host = parts.host, !host.isEmpty, parts.path.isEmpty,
              parts.query == nil, parts.fragment == nil,
              (1...65535).contains(parts.port ?? 443),
              raw == "https://" + host + (parts.port.map { ":\($0)" } ?? ""),
              let url = parts.url, url.absoluteString == raw else { return nil }
        return url
    }

    static func validToken(_ token: String, prefix: String) -> Bool {
        token.hasPrefix(prefix) && token.utf8.count == prefix.utf8.count + 43 &&
        token.utf8.dropFirst(prefix.utf8.count).allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    static func fingerprint(_ der: Data) -> String {
        SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
    }
}

enum Destination: String, Codable, Sendable {
    case draft, mcp, codex
}

struct Target: Codable, Equatable, Sendable {
    let project: String
    let destination: Destination
    let apply: Bool
    let astra: Bool

    var action: String {
        switch destination {
        case .draft: "Save draft"
        case .mcp: "Send to MCP"
        case .codex: apply ? "Run Codex with edits" : "Run Codex review"
        }
    }

    var impact: String {
        let detail = switch destination {
        case .draft: "The workspace saves your video as a private draft."
        case .mcp: "Connected agents can share your recording and notes with their AI providers."
        case .codex: (apply
            ? "Codex starts automatically and can edit the connected repository."
            : "Codex starts a read-only review of the connected repository.")
            + " Codex may send frames, notes, transcripts and code to its AI provider."
        }
        let review = astra ? " Astra sends selected frames and audio to OpenAI for a paid review." : ""
        return detail + review + " If cloud transcription is enabled, the workspace may send audio to OpenAI."
    }

    func validate() throws {
        guard !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              project.utf16.count <= 100, !project.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              destination == .codex || (!apply && !astra) else {
            throw ReproError("The workspace returned an invalid destination.")
        }
    }
}

struct Connection: Codable, Sendable {
    let id: UUID
    let origin: URL
    let pin: String?
    let token: String
    let target: Target
}

struct Accepted: Decodable, Sendable {
    let id: String
    let project: String
    let destination: Destination
}

enum CaptureRequest {
    static func pair(_ link: PairLink) -> URLRequest {
        make(origin: link.origin, path: "capture/pair", token: link.code, method: "POST")
    }

    static func check(_ connection: Connection) -> URLRequest {
        make(origin: connection.origin, path: "capture", token: connection.token, method: "GET")
    }

    static func upload(_ clip: Clip, to connection: Connection) throws -> URLRequest {
        var request = make(origin: connection.origin, path: "capture/recordings/" + clip.id.uuidString.lowercased(),
                           token: connection.token, method: "POST")
        request.setValue("video/mp4", forHTTPHeaderField: "Content-Type")
        request.setValue(try clip.info.header(durationMs: clip.durationMs), forHTTPHeaderField: "X-Repro-Meta")
        return request
    }

    private static func make(origin: URL, path: String, token: String, method: String) -> URLRequest {
        var request = URLRequest(url: origin.appending(path: path))
        request.httpMethod = method
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }
}
