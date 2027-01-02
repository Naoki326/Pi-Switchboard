#define _WIN32_WINNT 0x0A00
#define NTDDI_VERSION 0x0A00000C
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <sddl.h>
#include <objbase.h>
#include <string>
#include <vector>
#include <cstdio>
using namespace std;

static HANDLE control;
static wstring ownedProfile;
static void releaseProfile() {
    if (ownedProfile.empty()) return;
    HRESULT hr = DeleteAppContainerProfile(ownedProfile.c_str());
    if (FAILED(hr)) {
        fwprintf(stderr, L"profile cleanup failed %ls %lx\n", ownedProfile.c_str(), hr);
        ExitProcess(125);
    }
    ownedProfile.clear();
}
static bool sendStatus(string line) {
    DWORD sent = 0;
    line += '\n';
    return WriteFile(control, line.data(), (DWORD)line.size(), &sent, nullptr) && sent == line.size();
}
[[noreturn]] static void fail(const char *step, DWORD code = GetLastError()) {
    releaseProfile();
    string line = string("error ") + step + " " + to_string(code);
    if (!control || !sendStatus(line)) fprintf(stderr, "%s\n", line.c_str());
    ExitProcess(125);
}
static void require(BOOL ok, const char *step) { if (!ok) fail(step); }

static wstring sidText(PSID sid) {
    LPWSTR text;
    require(ConvertSidToStringSidW(sid, &text), "sid-text");
    wstring result(text);
    LocalFree(text);
    return result;
}
// The keeper supplies a fresh, private tree of plain copies. Never pass an existing project here.
static void installAcl(const wstring &dir, const wstring &user, const wstring &package, bool writable) {
    wstring sd = L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;" + user + L")(A;OICI;" +
        (writable ? L"0x13019f" : L"0x120089") + L";;;" + package + L")";
    PSECURITY_DESCRIPTOR desc;
    require(ConvertStringSecurityDescriptorToSecurityDescriptorW(sd.c_str(), SDDL_REVISION_1, &desc, nullptr), "descriptor");
    BOOL present, def;
    PACL acl;
    require(GetSecurityDescriptorDacl(desc, &present, &acl, &def), "dacl");
    DWORD err = SetNamedSecurityInfoW(const_cast<wchar_t*>(dir.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr);
    if (err) fail("apply-acl", err);
    LocalFree(desc);
}
static wstring quote(const wstring &arg) {
    wstring out = L"\"";
    size_t slashes = 0;
    for (wchar_t c : arg) {
        if (c == L'\\') { ++slashes; continue; }
        out.append(c == L'"' ? slashes*2+1 : slashes, L'\\');
        out += c;
        slashes = 0;
    }
    return out.append(2*slashes, L'\\') + L'"';
}
static bool stopping() {
    DWORD available;
    return !PeekNamedPipe(control, nullptr, 0, nullptr, &available, nullptr) || available != 0;
}
int wmain(int argc, wchar_t **argv) {
    if (argc < 3) return 125;
    STARTUPINFOW input{};
    GetStartupInfoW(&input);
    int n = 0;
    if (input.cbReserved2 >= sizeof(n)) memcpy(&n, input.lpReserved2, sizeof(n));
    if ((n != 4 && n != 6) || input.cbReserved2 < sizeof(n) + n*(1+sizeof(HANDLE))) fail("keeper-stdio", ERROR_INVALID_DATA);
    // libuv stores a count, one flag byte per fd, then unaligned HANDLEs.
    auto flags = input.lpReserved2 + sizeof(n);
    auto fd = [&](int i) {
        HANDLE h;
        memcpy(&h, flags+n+i*sizeof(HANDLE), sizeof(h));
        return h;
    };
    control = fd(3);
    if (GetFileType(control) != FILE_TYPE_PIPE) fail("keeper-control");
    require(SetHandleInformation(control, HANDLE_FLAG_INHERIT, 0), "private-control");
    bool bridge = n == 6;
    if (bridge && (!(flags[5] & 1) || GetFileType(fd(5)) != FILE_TYPE_PIPE)) fail("bridge", ERROR_INVALID_HANDLE);
    int count = bridge ? 6 : 3;
    vector<BYTE> table(sizeof(count)+count*(1+sizeof(HANDLE)));
    memcpy(table.data(), &count, sizeof(count));
    vector<HANDLE> allowed;
    for (int i=0; i<count; ++i) {
        HANDLE h = INVALID_HANDLE_VALUE;
        if (i<3 || i==5) {
            h = fd(i);
            require(SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "inherit-stdio");
            allowed.push_back(h);
            table[sizeof(count)+i] = flags[i];
        }
        memcpy(table.data()+sizeof(count)+count+i*sizeof(h), &h, sizeof(h));
    }
    wstring root = argv[1], cwd = root + L"\\work";
    SECURITY_CAPABILITIES caps{};
    const bool lease = wcscmp(argv[2], L"--lease") == 0;
    const bool command = wcscmp(argv[2], L"--command") == 0;
    if (command) {
        if (argc < 5 || bridge) fail("command", ERROR_INVALID_PARAMETER);
        HRESULT hr = DeriveAppContainerSidFromAppContainerName(argv[3], &caps.AppContainerSid);
        if (FAILED(hr)) fail("workspace-profile", hr);
    } else {
        GUID id;
        if (FAILED(CoCreateGuid(&id))) fail("guid", ERROR_GEN_FAILURE);
        wchar_t name[40];
        StringFromGUID2(id, name, 40);
        wstring profile = L"sb." + wstring(name+1,36);
        HRESULT hr = CreateAppContainerProfile(profile.c_str(), profile.c_str(), L"Switchboard isolated process", nullptr, 0, &caps.AppContainerSid);
        if (FAILED(hr)) fail("create-profile", hr);
        ownedProfile = profile;
        HANDLE token;
        require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token), "token");
        BYTE info[sizeof(TOKEN_USER)+SECURITY_MAX_SID_SIZE];
        DWORD size;
        require(GetTokenInformation(token, TokenUser, info, sizeof(info), &size), "user");
        CloseHandle(token);
        auto user = sidText(reinterpret_cast<TOKEN_USER*>(info)->User.Sid);
        auto package = sidText(caps.AppContainerSid);
        installAcl(root, user, package, false);
        installAcl(cwd, user, package, true);
        installAcl(root + L"\\home", user, package, true);
        if (!bridge) installAcl(root + L"\\tmp", user, package, true);
        if (lease) {
            // Install ACLs once, before the workspace contains any project-controlled files.
            if (sendStatus("leased " + string(profile.begin(), profile.end()))) {
                char byte;
                DWORD read;
                ReadFile(control, &byte, 1, &read, nullptr);
            }
            releaseProfile();
            return 0;
        }
    }

    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) fail("create-job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    require(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), "job-limits");
    STARTUPINFOEXW si{};
    si.StartupInfo.cb = sizeof(si);
    wchar_t desktop[] = L"winsta0\\default";
    si.StartupInfo.lpDesktop = desktop;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = fd(0);
    si.StartupInfo.hStdOutput = fd(1);
    si.StartupInfo.hStdError = fd(2);
    si.StartupInfo.cbReserved2 = (WORD)table.size();
    si.StartupInfo.lpReserved2 = table.data();
    constexpr DWORD attributes = 3;
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, attributes, 0, &bytes);
    vector<BYTE> storage(bytes);
    si.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    require(InitializeProcThreadAttributeList(si.lpAttributeList, attributes, 0, &bytes), "attributes");
    auto attach = [&](DWORD_PTR key, void *value, SIZE_T len, const char *what) {
        require(UpdateProcThreadAttribute(si.lpAttributeList, 0, key, value, len, nullptr, nullptr), what);
    };
    attach(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), "appcontainer");
    attach(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), "atomic-job");
    attach(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, allowed.data(), allowed.size()*sizeof(HANDLE), "handles");
    const int program = command ? 4 : 2;
    wstring cmdline = quote(argv[program]);
    for (int i=program+1; i<argc; ++i) cmdline += L" " + quote(argv[i]);
    PROCESS_INFORMATION child{};
    if (stopping()) fail("keeper-gone", ERROR_BROKEN_PIPE);
    auto environment = GetEnvironmentStringsW();
    if (!environment) fail("environment");
    require(CreateProcessW(argv[program], cmdline.data(), nullptr, nullptr, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
        environment, cwd.c_str(), &si.StartupInfo, &child), "create-process");
    FreeEnvironmentStringsW(environment);
    DeleteProcThreadAttributeList(si.lpAttributeList);
    FreeSid(caps.AppContainerSid);
    BOOL member = FALSE;
    if (!IsProcessInJob(child.hProcess, job, &member) || !member) {
        require(TerminateProcess(child.hProcess, 125), "terminate-suspended");
        WaitForSingleObject(child.hProcess, INFINITE);
        fail("job-membership", ERROR_INVALID_DATA);
    }
    for (HANDLE h : allowed) CloseHandle(h);
    if (ResumeThread(child.hThread) == DWORD(-1)) fail("resume");
    CloseHandle(child.hThread);
    bool stop = !sendStatus("launched " + to_string(child.dwProcessId));
    while (!stop) {
        DWORD result = WaitForSingleObject(child.hProcess, 20);
        if (result == WAIT_OBJECT_0) break;
        if (result == WAIT_FAILED) fail("wait");
        stop = stopping();
    }
    require(TerminateJobObject(job, 124), "terminate-job");
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION usage{};
    do {
        require(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &usage, sizeof(usage), nullptr), "job-accounting");
        if (usage.ActiveProcesses) Sleep(5);
    } while (usage.ActiveProcesses);
    DWORD code;
    require(GetExitCodeProcess(child.hProcess, &code), "exit-code");
    CloseHandle(child.hProcess);
    CloseHandle(job);
    releaseProfile();
    sendStatus(string(stop ? "stopped " : "exit ") + to_string(code) + " total=" + to_string(usage.TotalProcesses) + " active=0");
    ExitProcess(0);
}
