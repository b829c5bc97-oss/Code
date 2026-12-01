// Runs inside the Shizuku helper process with shell ("developer") rights.
package com.linkdesk.app;

import android.view.Surface;

interface IShellService {
    void destroy() = 16777114; // reserved by Shizuku

    boolean startMirror(in Surface surface, int width, int height) = 1;
    void stopMirror() = 2;
    boolean touch(int action, float x, float y) = 3;
    boolean scroll(float x, float y, float h, float v) = 4;
    boolean key(int keyCode) = 5;
    boolean text(String s) = 6;
    String exec(String cmd) = 7;
    int uid() = 8;
    boolean panel(boolean on) = 9;
}
