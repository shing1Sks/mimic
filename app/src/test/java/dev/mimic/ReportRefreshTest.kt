package dev.mimic

import dev.mimic.hid.ReportRefresh
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReportRefreshTest {
    private fun dueTimes(r: ReportRefresh, from: Long, to: Long) = (from..to).filter { r.due(it) }

    @Test fun nothingIsDueBeforeTheFirstChange() {
        assertTrue(dueTimes(ReportRefresh(), 0, 5_000).isEmpty())
    }

    @Test fun aChangeIsRepeatedAtEachStepThenStops() {
        val r = ReportRefresh(longArrayOf(40, 150, 500))
        r.changed(1_000)
        assertEquals(listOf(1_040L, 1_150L, 1_500L), dueTimes(r, 1_000, 10_000))
    }

    @Test fun anotherChangeStartsTheRepeatsOver() {
        val r = ReportRefresh(longArrayOf(40, 150))
        r.changed(0)
        assertTrue(r.due(40))
        r.changed(100)
        assertEquals(listOf(140L, 250L), dueTimes(r, 41, 1_000))
    }

    /** The sender thread can stall (phone busy): the steps it slept through give one repeat, not a burst. */
    @Test fun stepsMissedTogetherGiveOneRepeat() {
        val r = ReportRefresh(longArrayOf(40, 150, 500))
        r.changed(0)
        assertTrue(r.due(600))
        assertFalse(r.due(601))
    }

    /** A lost key release must be re-sent long enough to outlast a short bad patch on the link. */
    @Test fun theDefaultRepeatsOutlastABadSecond() {
        val r = ReportRefresh()
        r.changed(0)
        assertTrue(dueTimes(r, 0, 10_000).any { it >= 1_000 })
    }
}
