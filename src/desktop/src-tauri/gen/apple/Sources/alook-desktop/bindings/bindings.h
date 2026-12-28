#pragma once

namespace ffi {
    extern "C" {
        void start_app();
        void alook_startup_native_entry();
        void alook_mobile_push_prepare_launch();
        void alook_network_changed();
        void alook_native_oauth_intake_url(const unsigned char *bytes, unsigned long len);
        void alook_native_oauth_session_cancelled(const unsigned char *bytes, unsigned long len);
    }
}

