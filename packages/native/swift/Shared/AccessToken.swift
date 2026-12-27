import Foundation

/// The application token Cloudflare Access issues after a login. Access takes the same token from the
/// `cloudflared` command and from a browser's `CF_Authorization` cookie, so a login finished in the
/// person's own browser can sign the app in.
struct AccessToken: Equatable {
    static let cookieName = "CF_Authorization"

    let value: String
    let expires: Date

    /// Only a well-formed token that is still valid; anything else a command printed is refused.
    init?(_ text: String, now: Date = Date()) {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        guard parts.count == 3,
              parts.allSatisfy({ !$0.isEmpty && $0.unicodeScalars.allSatisfy(allowed.contains) }),
              let claims = Self.decode(String(parts[1])),
              let seconds = (claims["exp"] as? NSNumber)?.doubleValue
        else { return nil }
        let expires = Date(timeIntervalSince1970: seconds)
        guard expires > now else { return nil }
        self.value = value
        self.expires = expires
    }

    /// The cookie Access itself would set: this host only, never readable by the page.
    func cookie(for origin: URL) -> HTTPCookie? {
        guard let host = origin.host?.lowercased() else { return nil }
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: Self.cookieName,
            .value: value,
            .domain: host,
            .path: "/",
            .expires: expires,
            .sameSitePolicy: HTTPCookieStringPolicy.sameSiteLax,
            HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        ]
        if origin.scheme?.lowercased() == "https" { properties[.secure] = "TRUE" }
        return HTTPCookie(properties: properties)
    }

    private static func decode(_ part: String) -> [String: Any]? {
        var base64 = part.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}
