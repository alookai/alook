package ai.alook.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkChangeMonitorTest {
    @Test
    fun suppressesInitialBaselineAndDuplicateCallbacks() {
        var changes = 0
        val tracker = NetworkChangeTracker { changes += 1 }
        val wifi = NetworkFingerprint(
            networkKey = "net-1",
            transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT,
            interfaceName = "wlan0",
        )

        assertFalse(tracker.onSnapshot(wifi))
        assertFalse(tracker.onSnapshot(wifi))
        assertEquals(0, changes)
    }

    @Test
    fun ignoresInitialInterfaceHydrationOnSameNetworkAndTransports() {
        var changes = 0
        val tracker = NetworkChangeTracker { changes += 1 }

        assertFalse(
            tracker.onSnapshot(
                NetworkFingerprint(
                    networkKey = "net-1",
                    transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT,
                    interfaceName = null,
                ),
            ),
        )
        assertFalse(
            tracker.onSnapshot(
                NetworkFingerprint(
                    networkKey = "net-1",
                    transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT,
                    interfaceName = "wlan0",
                ),
            ),
        )
        assertEquals(0, changes)
    }

    @Test
    fun firesOnWifiToCellularAndVpnToggleTransitions() {
        var changes = 0
        val tracker = NetworkChangeTracker { changes += 1 }
        val wifi = NetworkFingerprint(
            networkKey = "net-1",
            transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT,
            interfaceName = "wlan0",
        )
        val wifiVpn = NetworkFingerprint(
            networkKey = "net-1",
            transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT or NetworkChangeTracker.TRANSPORT_VPN_BIT,
            interfaceName = "tun0",
        )
        val cellular = NetworkFingerprint(
            networkKey = "net-2",
            transports = NetworkChangeTracker.TRANSPORT_CELLULAR_BIT,
            interfaceName = "rmnet0",
        )

        assertFalse(tracker.onSnapshot(wifi))
        assertTrue(tracker.onSnapshot(wifiVpn))
        assertFalse(tracker.onSnapshot(wifiVpn))
        assertTrue(tracker.onSnapshot(wifi))
        assertTrue(tracker.onSnapshot(cellular))
        assertEquals(3, changes)
    }

    @Test
    fun firesOnInterfaceSwitchAndAfterNetworkLossReconnect() {
        var changes = 0
        val tracker = NetworkChangeTracker { changes += 1 }
        val wifi = NetworkFingerprint(
            networkKey = "net-1",
            transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT,
            interfaceName = "wlan0",
        )
        val tunSameNet = NetworkFingerprint(
            networkKey = "net-1",
            transports = NetworkChangeTracker.TRANSPORT_WIFI_BIT,
            interfaceName = "tun0",
        )

        assertFalse(tracker.onSnapshot(wifi))
        assertTrue(tracker.onSnapshot(tunSameNet))
        tracker.onLost("net-1")
        assertTrue(tracker.onSnapshot(wifi))
        assertEquals(2, changes)
    }
}
