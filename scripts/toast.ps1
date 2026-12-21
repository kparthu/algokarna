param(
    [Parameter(Mandatory = $true)][string]$Title,
    [string]$Body = ""
)

$ErrorActionPreference = "Stop"

# Windows 10/11 toast shown under the registered K.A.R.N.A. app identity.
# The display name and logo come from:
#   HKCU\Software\Classes\AppUserModelId\KARNA.TradingAgent
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

function Convert-ToXmlText([string]$value) {
    return [System.Security.SecurityElement]::Escape($value)
}

$titleXml = Convert-ToXmlText $Title
$bodyXml = Convert-ToXmlText $Body
$xmlText = "<toast><visual><binding template=""ToastGeneric"">" +
    "<text>$titleXml</text><text>$bodyXml</text>" +
    "</binding></visual></toast>"

$document = New-Object Windows.Data.Xml.Dom.XmlDocument
$document.LoadXml($xmlText)
$toast = New-Object Windows.UI.Notifications.ToastNotification -ArgumentList $document
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("KARNA.TradingAgent").Show($toast)
