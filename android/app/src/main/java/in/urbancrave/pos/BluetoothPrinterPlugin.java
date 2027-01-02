package in.urbancrave.pos;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.io.OutputStream;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(
    name = "BluetoothPrinter",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = {
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_SCAN
            }
        )
    }
)
public class BluetoothPrinterPlugin extends Plugin {
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private BluetoothSocket activeSocket = null;
    private String activeAddress = null;

    private BluetoothAdapter getAdapter() {
        BluetoothManager mgr = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        return mgr != null ? mgr.getAdapter() : BluetoothAdapter.getDefaultAdapter();
    }

    private boolean needsRuntimeBtPermission() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
            && getPermissionState("bluetooth") != PermissionState.GRANTED;
    }

    @PluginMethod
    public void listPaired(PluginCall call) {
        if (needsRuntimeBtPermission()) {
            requestPermissionForAlias("bluetooth", call, "listPairedPermCallback");
            return;
        }
        doListPaired(call);
    }

    @PermissionCallback
    private void listPairedPermCallback(PluginCall call) {
        if (needsRuntimeBtPermission()) {
            call.reject("Bluetooth permission is required to find your thermal printer.");
            return;
        }
        doListPaired(call);
    }

    @SuppressLint("MissingPermission")
    private void doListPaired(PluginCall call) {
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null) {
            call.reject("Bluetooth is not supported on this device.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Please turn on Bluetooth in Android settings first.");
            return;
        }
        Set<BluetoothDevice> bonded = adapter.getBondedDevices();
        JSArray devices = new JSArray();
        if (bonded != null) {
            for (BluetoothDevice d : bonded) {
                JSObject item = new JSObject();
                String name = d.getName();
                item.put("name", (name != null && !name.trim().isEmpty()) ? name.trim() : d.getAddress());
                item.put("address", d.getAddress());
                devices.put(item);
            }
        }
        JSObject ret = new JSObject();
        ret.put("devices", devices);
        call.resolve(ret);
    }

    @PluginMethod
    public void print(PluginCall call) {
        if (needsRuntimeBtPermission()) {
            requestPermissionForAlias("bluetooth", call, "printPermCallback");
            return;
        }
        doPrint(call);
    }

    @PermissionCallback
    private void printPermCallback(PluginCall call) {
        if (needsRuntimeBtPermission()) {
            call.reject("Bluetooth permission denied. Allow Nearby Devices permission in App Settings.");
            return;
        }
        doPrint(call);
    }

    @SuppressLint("MissingPermission")
    private void doPrint(PluginCall call) {
        final String address = call.getString("address");
        final String b64 = call.getString("data");
        if (address == null || address.trim().isEmpty()) {
            call.reject("Printer Bluetooth address is missing. Pair printer again in Settings.");
            return;
        }
        if (b64 == null || b64.isEmpty()) {
            call.reject("No print data provided.");
            return;
        }
        final byte[] bytes;
        try {
            bytes = Base64.decode(b64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid base64 print payload.");
            return;
        }

        executor.execute(() -> {
            try {
                writeWithRetry(address.trim(), bytes);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Printer error: " + (e.getMessage() != null ? e.getMessage() : "Could not connect to printer"));
            }
        });
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        executor.execute(() -> {
            closeSocket();
            call.resolve();
        });
    }

    @SuppressLint("MissingPermission")
    private void writeWithRetry(String address, byte[] bytes) throws IOException {
        try {
            ensureConnected(address);
            writeBytes(bytes);
        } catch (IOException firstErr) {
            // Reconnect once in case the printer went to sleep or was power-cycled
            closeSocket();
            ensureConnected(address);
            writeBytes(bytes);
        }
    }

    @SuppressLint("MissingPermission")
    private void ensureConnected(String address) throws IOException {
        if (activeSocket != null && activeSocket.isConnected() && address.equalsIgnoreCase(activeAddress)) {
            return;
        }
        closeSocket();
        BluetoothAdapter adapter = getAdapter();
        if (adapter == null) throw new IOException("Bluetooth not available");
        if (!adapter.isEnabled()) throw new IOException("Bluetooth is turned off");
        try {
            adapter.cancelDiscovery();
        } catch (Exception ignored) {
        }
        BluetoothDevice device = adapter.getRemoteDevice(address);
        BluetoothSocket sock = null;
        try {
            sock = device.createRfcommSocketToServiceRecord(SPP_UUID);
            sock.connect();
        } catch (IOException secureErr) {
            if (sock != null) {
                try { sock.close(); } catch (IOException ignored) {}
            }
            // Fallback for EZO / MTP-II / generic ESC-POS printers that require insecure RFCOMM
            sock = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
            sock.connect();
        }
        activeSocket = sock;
        activeAddress = address;
    }

    private void writeBytes(byte[] bytes) throws IOException {
        if (activeSocket == null) throw new IOException("Printer socket not connected");
        OutputStream os = activeSocket.getOutputStream();
        int chunkSize = 512;
        for (int offset = 0; offset < bytes.length; offset += chunkSize) {
            int len = Math.min(chunkSize, bytes.length - offset);
            os.write(bytes, offset, len);
            os.flush();
            if (offset + len < bytes.length) {
                try { Thread.sleep(15); } catch (InterruptedException ignored) {}
            }
        }
    }

    private void closeSocket() {
        if (activeSocket != null) {
            try { activeSocket.close(); } catch (IOException ignored) {}
        }
        activeSocket = null;
        activeAddress = null;
    }

    @Override
    protected void handleOnDestroy() {
        closeSocket();
        executor.shutdownNow();
        super.handleOnDestroy();
    }
}
