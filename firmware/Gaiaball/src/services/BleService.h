#pragma once
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <stddef.h>
#include <stdint.h>

#include <atomic>

#include "../logic/Packets.h"

class NimBLEServer;
class NimBLECharacteristic;

namespace gaia {

class ConfigStore;
class CommandGate;

// Command opcodes with special handling inside BleService. Every other opcode is
// forwarded verbatim through the command queue.
// 0x00/0x01: reserved (legacy LED on/off; removed — no client ever sent them).
constexpr uint8_t kCmdUnlock = 0x20;  // executed inline: CommandGate::unlock(slot, PIN)

// One command-characteristic write, as handed to the App task.
// connSlot is the CommandGate connId (0/1) of the writer. arg excludes the opcode; its
// 10 bytes fit the longest argument (0x17 anchor), and a longer one drops the write.
// unlockedAtEnqueue (0/1) is CommandGate::isUnlocked(connSlot) sampled when the write
// arrived: the App task MUST authorize gated opcodes with this field, not by
// re-querying the gate (the slot may have been re-locked or reused by another
// central by the time the command is executed).
struct BleCommand {
  uint8_t opcode;
  uint8_t connSlot;
  uint8_t argLen;
  uint8_t arg[10];
  uint8_t unlockedAtEnqueue;
};

// NimBLE GATT server: one service, six characteristics (short ids 1..6):
//   1 IMU     NOTIFY|READ    ImuPacket
//   2 command WRITE|WRITE_NR opcode + args (see BleCommand)
//   3 CO2     NOTIFY|READ    Co2Packet
//   4 config  READ|WRITE     TLV (read = the read-only 0x35 imuDetected and 0x37
//                            unlockState of the reading connection, then
//                            ConfigStore::serializeTlv, PIN redacted; write = ConfigStore::applyTlv,
//                            requires the writer's connection to be unlocked)
//   5 diag    NOTIFY|READ    DiagPacket
//   6 nav     NOTIFY|READ    NavPacket (globe navigation pose)
//
// Connections: up to 2 concurrent centrals, mapped to CommandGate slots 0/1.
// Advertising is restarted after each connect while fewer than 2 are connected and
// after every disconnect. A connection that finds both slots taken is dropped.
//
// Threading:
//  - All NimBLE callbacks run on the NimBLE host task and never block: command
//    writes are pushed (non-blocking) to commandQueue(); only the cheap 0x20 unlock
//    runs inline. A full queue drops the command with a warning.
//  - Config writes call ConfigStore::applyTlv on the host task, which fires the
//    ConfigStore onChange handler synchronously there: onChange handlers MUST be
//    quick and non-blocking (set flags / queue work for the App task; no NVS save,
//    no I2C/UART, no delays). PIN changes must be forwarded to CommandGate::setPin
//    by that handler.
//  - notifyImu/Co2/Diag/Nav are meant for the App task. Calling setValue()/notify() from
//    a non-BLE task is the de facto pattern used by NimBLE-Arduino 1.x apps (setValue
//    copies inside a critical section; notify() hands an mbuf to the host stack).
//    The library's m_subscribedVec, however, is unsynchronized: a narrow race with a
//    concurrent (un)subscribe/disconnect is accepted, mitigated by the subMask_
//    early-out. No heap allocation of our own in these paths.
//  - Subscription state is tracked per characteristic and per slot in atomics
//    written by the host task, so anySubscriber() is safe from any task.
//
// The device name is taken from GaiaConfig::bleName in begin(); a renamed device
// takes effect after reboot (no runtime re-init).
//
// The App task executes queued commands and enforces the PIN for sensitive opcodes
// using BleCommand::unlockedAtEnqueue (policy: commandAccess() in CommandGate.h; 0x17
// anchor and 0x18 end-of-CO2-pulse are the open opcodes, 0x00/0x01 are unknown). The 0x20 unlock itself
// is rate-limited by CommandGate (5 consecutive failures -> 30 s lockout per slot).
class BleService {
 public:
  static constexpr uint8_t kMaxConns = 2;
  static constexpr UBaseType_t kCommandQueueDepth = 8;
  static constexpr uint8_t kNoSlot = 0xFF;

  // Initializes NimBLE, builds the GATT table and starts advertising.
  // Returns false if the command queue or any GATT object could not be created.
  bool begin(ConfigStore &store, CommandGate &gate);

  void notifyImu(const ImuPacket &p);
  void notifyCo2(const Co2Packet &p);
  void notifyDiag(const DiagPacket &p);
  void notifySensors(const SensorsPacket &p);      // same characteristic as diag
  void notifyAudioChunk(const AudioChunkPacket &p);  // same characteristic as diag
  void notifyMagChunk(const MagChunkPacket &p);       // same characteristic as diag
  void notifyNav(const NavPacket &p);

  // charSel = characteristic short id: 1 (IMU), 3 (CO2), 5 (diag) or 6 (nav). Other ids:
  // false.
  bool anySubscriber(uint16_t charSel) const;

  // Queue of BleCommand items for the App task (depth 8). nullptr before begin().
  QueueHandle_t commandQueue() const { return cmdQueue_; }

  // Read-only imuDetected status (TLV 0x35, see logic/ImuStatus.h), at the start of every
  // config read (logic/StatusRecords.h). The App sets it once after the IMU service starts; before that it reads
  // as 0 (IMU off, nothing found).
  void setImuStatus(uint8_t status) { imuStatus_.store(status); }

  uint8_t connectedCount() const { return connCount_.load(); }

  // Connection interval granted by the central, in 0.1 ms per LSB (0 = not connected).
  // The firmware REQUESTS 7.5-15 ms on connect; the central may refuse, so the granted
  // value travels in the diagnostics packet. It is the hard ceiling on every notify
  // rate: max notifications/s = (packets per connection event) / (interval).
  // Safe from any task (reads the NimBLE host's own connection descriptor).
  uint16_t connIntervalMsX10() const;

 private:
  class ServerCb;
  class CommandCb;
  class ConfigCb;
  class NotifyCb;

  enum NotifyIdx : uint8_t {
    kIdxImu = 0,
    kIdxCo2 = 1,
    kIdxDiag = 2,
    kIdxNav = 3,
    kNotifyChars = 4
  };

  // Host-task-only helpers.
  uint8_t slotOf(uint16_t connHandle) const;
  uint8_t claimSlot(uint16_t connHandle);
  void releaseSlot(uint8_t slot);
  void restartAdvertisingIfRoom();
  void onSubscribe(uint8_t idx, uint16_t connHandle, uint16_t subValue);
  void onCommandWrite(uint16_t connHandle, const uint8_t *data, size_t len);
  void onConfigWrite(uint16_t connHandle, const uint8_t *data, size_t len);
  void onConfigRead(NimBLECharacteristic *chr, uint16_t connHandle);

  void notify(uint8_t idx, const void *data, size_t len);

  ConfigStore *store_ = nullptr;
  CommandGate *gate_ = nullptr;
  NimBLEServer *server_ = nullptr;
  NimBLECharacteristic *notifyChars_[kNotifyChars] = {nullptr, nullptr, nullptr, nullptr};
  QueueHandle_t cmdQueue_ = nullptr;

  uint16_t connHandles_[kMaxConns] = {0xFFFF, 0xFFFF};  // host task only; 0xFFFF = free
  // Mirror of one live handle for connIntervalMsX10(), which runs on the App task.
  std::atomic<uint16_t> liveHandle_{0xFFFF};
  std::atomic<uint8_t> connCount_{0};
  std::atomic<uint8_t> imuStatus_{0};  // IMU off, nothing found: until App sets it
  // Bit n set = slot n has notifications enabled on that characteristic.
  std::atomic<uint8_t> subMask_[kNotifyChars] = {{0}, {0}, {0}, {0}};
};

}  // namespace gaia
