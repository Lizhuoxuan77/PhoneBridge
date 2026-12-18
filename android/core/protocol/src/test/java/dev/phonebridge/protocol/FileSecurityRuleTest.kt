package dev.phonebridge.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FileSecurityRuleTest {
    @Test fun orderedFirstMatchAndDefaults() {
        val first = FileSecurityRule("a", "/docs/private", read = "deny", write = "ask", delete = "deny")
        val second = FileSecurityRule("b", "/docs", read = "allow", write = "allow", delete = "allow")
        val rules = listOf(first, second)

        assertEquals("/docs/private", FileSecurityRules.normalizePath("docs/private/"))
        assertEquals(first, FileSecurityRules.firstMatch(rules, "/docs/private/a.txt"))
        assertEquals(second, FileSecurityRules.firstMatch(rules, "/docs/public/a.txt"))
        assertNull(FileSecurityRules.firstMatch(rules, "/downloads/a.txt"))
        assertEquals("deny", FileSecurityRules.modeFor(rules, "/docs/private/a.txt", FileSecurityAction.READ, "allow"))
        assertEquals("ask", FileSecurityRules.modeFor(rules, "/docs/private/a.txt", FileSecurityAction.WRITE, "allow"))
        assertEquals("allow", FileSecurityRules.modeFor(rules, "/downloads/a.txt", FileSecurityAction.WRITE, "allow"))
        assertEquals("deny", FileSecurityRules.strictest("ask", "deny"))
        assertEquals("ask", FileSecurityRules.strictest("allow", "ask"))
    }

    @Test fun rootRuleMatchesEverySharedPath() {
        val rule = FileSecurityRule("root", "/", read = "ask", write = "deny", delete = "deny")
        assertEquals(rule, FileSecurityRules.firstMatch(listOf(rule), "/camera/a.jpg"))
        assertEquals("deny", FileSecurityRules.modeFor(listOf(rule), "/camera/a.jpg", FileSecurityAction.WRITE, "allow"))
    }
}
