#pragma once
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <stdint.h>

#include <atomic>

#include "logic/Co2Trigger.h"
#include "logic/CommandGate.h"
#include "logic/StillnessDetector.h"
#include "logic/NavEngine.h"
#include "logic/NotifyThrottle.h"
#include "logic/SerialCommand.h"
#include "logic/VirtualCo2Pulse.h"
#include "services/AudioService.h"
#include "services/BleService.h"
#include "services/Co2Service.h"
#include "services/ConfigStore.h"
#include "services/Diagnostics.h"
#include "services/ImuService.h"
#include "services/LedController.h"
#include "services/PotService.h"

namespace gaia {

// Application core: owns every service, boots them in order and runs the App task
// (core 1, prio 2) that moves data between them. See firmware/docs/architecture.md.
//
// Cross-task boundaries handled here:
//  - Audio peak callback (audio task) only stores lastPeakMs_ + peakPending_; the App
//    task triggers the virtual CO2 pulse and drives the sound LED.
//  - Audio threshold provider (audio task) reads threshold_, an atomic (dBFS) the App
//    task refreshes after every PotService::poll() (PotService itself is single-task);
//    the audio task converts it to counts of the active breath metric.
//  - Breath bit: the audio task publishes breathRecognized() and a latch; the IMU
//    packet sender ORs both into kImuBreath and clears the latch (takeBreathLatch),
//    and the SensorsPacket reads triggerLevelCounts(). All three are atomics.
//  - ConfigStore onChange (NimBLE host task) only sets configDirty_; the App task
//    re-applies the config to every service.
//  - Globe navigation (nav_) is App-task-only: it learns about IMU reference changes
//    from ImuSample::zeroEpoch, which the IMU task stamps on every queued sample. The
//    0x17 anchor is staged by dispatch() and applied by updateNav(), both on this task.
class App {
 public:
  // Boots everything and starts all tasks. Call once from setup().
  void begin();

 private:
  static void taskEntry(void *arg);
  void taskLoop();

  void handleImuSample(const ImuSample &s);
  // Globe navigation, on EVERY IMU sample (before the IMU notify throttle): steps nav_
  // and notifies the nav characteristic when a packet is due and someone listens.
  void updateNav(const ImuSample &s);
  // 1 Hz NavPacket with valid = 0 while navigation is off or the IMU is silent.
  void maybeSendNavKeepalive(uint32_t nowMs);
  // THE one place that copies config scalars into the App-task mirrors (and derived
  // settings: gate PIN, throttle rate, virtual-pulse params, CO2 trigger, navigation
  // engine). begin() and applyConfigIfDirty() both call it; never copy a field outside
  // it.
  void applySnapshot(const GaiaConfig &cfg);
  void applyConfigIfDirty();
  void handleSerialInput();  // App task: answers "GB?VER" on the USB serial port
  void sendVersionReply();   // one "GB VER <v> PROTO <n>" line, bypassing the Logger
  // Virtual pulse peak while active; otherwise the real reading (co2Enabled=1) or
  // the legacy fallback 600 (co2Enabled=0).
  uint16_t reportedCo2Ppm(uint32_t nowMs);
  void updateSoundLed(uint32_t nowMs);
  void maybeNotifyCo2(uint32_t nowMs);
  void sendDiag(uint32_t nowMs);
  void sendSensors(uint32_t nowMs);
  void maybeSendAudioChunk(uint32_t nowMs);
  void maybeSendMagChunk(uint32_t nowMs);
  void drainCommands();
  void dispatch(const BleCommand &cmd);
  // Command 0x17: stages the anchor in nav_, then requests the IMU zero.
  void anchorNavigation(const BleCommand &cmd);
  void persistCapturedMounting();

  ConfigStore store_;
  CommandGate gate_;
  LedController led_;
  BleService ble_;
  ImuService imu_;
  AudioService audio_;
  PotService pot_;
  Co2Service co2_;
  Diagnostics diag_;
  NotifyThrottle imuThrottle_;
  StillnessDetector stillness_;  // App task: fed by every IMU sample; the audio task reads moving

  TaskHandle_t task_ = nullptr;

  // Cross-task handoffs.
  std::atomic<uint32_t> lastPeakMs_{0};
  std::atomic<bool> peakPending_{false};
  std::atomic<float> threshold_{-35.5f};  // breath threshold, dBFS (pot or TLV 0x2B)
  std::atomic<bool> configDirty_{false};

  // App-task-only state.
  VirtualCo2Pulse virtualPulse_;  // pure logic; triggered/consumed only here
  Co2Trigger co2Trigger_;         // pure logic; drives the Co2Packet trigger flag
  NavEngine nav_;                 // pure logic; fed by updateNav(), configured in applySnapshot
  SerialCommandParser serialCmd_; // "GB?VER" on the USB serial port (handleSerialInput)
  uint8_t imuNotifyHz_ = 0;
  uint16_t co2AlertPpm_ = 2000;
  bool co2Enabled_ = true;
  bool audioEnabled_ = true;
  bool potControls_ = true;
  bool audioBpf_ = true;
  bool breathMetricPeak_ = false;  // SensorsPacket flag bit 4
  bool breathAdaptive_ = false;    // SensorsPacket flag bit 5
  uint16_t audioHpHz_ = 10;
  uint16_t audioLpHz_ = 200;
  bool peakSeen_ = false;
  uint32_t peakMs_ = 0;
  uint16_t imuSeq_ = 0;
  uint16_t co2Seq_ = 0;
  uint16_t diagSeq_ = 0;
  uint16_t sensorsSeq_ = 0;
  uint16_t audioChunkSeq_ = 0;
  uint16_t magChunkSeq_ = 0;
  uint16_t navSeq_ = 0;  // shared by pose packets and keepalives (one characteristic)
  uint32_t imuNotifiesInWindow_ = 0;
  uint32_t diagWindowStartMs_ = 0;
  uint32_t lastPotMs_ = 0;
  uint32_t lastLedMs_ = 0;
  uint32_t lastDiagMs_ = 0;
  uint32_t lastSensorsMs_ = 0;
  uint32_t lastCo2NotifyMs_ = 0;
  uint16_t lastCo2Ppm_ = 0;
  uint8_t lastCo2Flags_ = 0;
  bool co2Sent_ = false;
};

}  // namespace gaia
