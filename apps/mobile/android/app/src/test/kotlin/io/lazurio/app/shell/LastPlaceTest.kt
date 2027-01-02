package io.lazurio.app.shell

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LastPlaceTest {
    @get:Rule val folder = TemporaryFolder()

    @Test
    fun thePlaceStaysUntilItIsForgotten() {
        val file = File(folder.root, "last-place")
        val last = LastPlace(file)
        assertNull(last.read())
        last.keep("https://t3code.example/a")
        last.keep("https://t3code.example/b")
        assertEquals("https://t3code.example/b", LastPlace(file).read())
        last.forget()
        assertNull(last.read())
    }

    @Test
    fun aPlaceThatCannotBeKeptIsNoFailure() {
        val last = LastPlace(File(folder.root, "missing/last-place"))
        last.keep("https://t3code.example/a")
        assertNull(last.read())
    }
}
