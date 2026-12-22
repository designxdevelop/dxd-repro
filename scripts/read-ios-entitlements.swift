import Foundation
import Security

// Read the signed entitlements through Security.framework for both DER and XML signatures.
let path = URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL
var code: SecStaticCode?
var info: CFDictionary?
guard SecStaticCodeCreateWithPath(path, [], &code) == errSecSuccess, let code,
      SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
      let fields = info as? [String: Any],
      let entitlements = fields[kSecCodeInfoEntitlementsDict as String] as? [String: Any] else {
    FileHandle.standardError.write(Data("Could not read the signed app entitlements.\n".utf8))
    exit(1)
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: entitlements))
