package dev.mimic.hid

/**
 * Says when to send a held state (keys, mouse buttons) to the PC again after it changed.
 *
 * Android can accept a Bluetooth HID report and the PC still never get it (a busy link drops it).
 * A lost key release leaves Windows thinking the key is held: it repeats it about 30 times a second
 * until something else is pressed, so the cursor hides as if typing, menus close as soon as they
 * open and drags cancel. A lost button release is a stuck drag. Sending the same state again is
 * harmless (the PC sees nothing new), so after every change it goes out again at each of [afterMs].
 */
class ReportRefresh(private val afterMs: LongArray = AFTER_MS) {
    private var changedAt = -1L
    private var next = 0

    /** The state just went out in a new form: start the repeats over from [now]. */
    fun changed(now: Long) { changedAt = now; next = 0 }

    /** True when a repeat of the current state is due at [now]. Steps missed together (a stalled sender) give one repeat. */
    fun due(now: Long): Boolean {
        if (changedAt < 0 || next >= afterMs.size || now - changedAt < afterMs[next]) return false
        while (next < afterMs.size && now - changedAt >= afterMs[next]) next++
        return true
    }

    companion object {
        /** Spread out so one bad patch on the link cannot swallow them all; done in 1.5 s. */
        val AFTER_MS = longArrayOf(40, 150, 500, 1500)
    }
}
